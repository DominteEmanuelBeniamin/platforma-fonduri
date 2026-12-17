-- #150 + #152: salvarea într-o tranzacție scrie și termenele relative.
--
-- `apply_template_save` (20261203100000) scrie o listă fixă de coloane pe
-- fiecare tabel, făcută înainte de `deadline_anchor` și `deadline_offset_days`
-- (20261214130000). Fără migrarea asta, editorul ar trimite termenele, iar
-- funcția le-ar ignora fără nicio eroare. Restul funcției e neschimbat.

create or replace function public.apply_template_save(
  p_template_id uuid,
  p_base_version integer,
  p_actor uuid,
  p_plan jsonb
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog
as $fn$
declare
  v_current integer;
  v_status text;
  v_expected integer;
  v_count integer;
  v_version integer;
begin
  -- Aceeași ordine a blocărilor ca celelalte RPC-uri #105: întâi referințele
  -- de cont, apoi rândurile.
  perform pg_advisory_xact_lock_shared(105, 1);
  perform pg_advisory_xact_lock(105, 2);

  if p_template_id is null or p_base_version is null or p_actor is null
     or p_plan is null or jsonb_typeof(p_plan) is distinct from 'object' then
    raise exception using errcode = 'P0001', message = 'template_plan_invalid';
  end if;

  select tree_version, status into v_current, v_status
    from public.project_templates
   where id = p_template_id
   for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'template_not_found';
  end if;
  if v_current <> p_base_version then
    raise exception using errcode = 'P0001', message = 'template_version_conflict',
      detail = v_current::text;
  end if;

  -- Numele, descrierea și ancora termenelor. `template_names.reserve()` refuză un nume ocupat
  -- (template_name_taken), iar tranzacția anulează tot restul.
  if jsonb_typeof(p_plan -> 'template_update') = 'object' then
    update public.project_templates t
       set name = case when p_plan -> 'template_update' ? 'name' then p_plan -> 'template_update' ->> 'name' else t.name end,
           description = case when p_plan -> 'template_update' ? 'description' then p_plan -> 'template_update' ->> 'description' else t.description end,
           deadline_anchor = case when p_plan -> 'template_update' ? 'deadline_anchor' then p_plan -> 'template_update' ->> 'deadline_anchor' else t.deadline_anchor end
     where t.id = p_template_id;
  end if;

  -- Inserările, pe niveluri. Părintele fiecărui rând nou trebuie să fie al
  -- acestui șablon (nou în aceeași cerere sau existent).
  insert into public.template_phases (id, template_id, project_status_id, name, slug, order_index, is_active)
  select r.id, p_template_id, r.project_status_id, r.name, r.slug, r.order_index, true
    from jsonb_populate_recordset(null::public.template_phases, coalesce(p_plan -> 'phase_inserts', '[]'::jsonb)) r;

  v_expected := jsonb_array_length(coalesce(p_plan -> 'activity_inserts', '[]'::jsonb));
  insert into public.template_activities (id, template_phase_id, name, order_index, default_consultant_id, deadline_offset_days, is_active)
  select r.id, r.template_phase_id, r.name, r.order_index, r.default_consultant_id, r.deadline_offset_days, true
    from jsonb_populate_recordset(null::public.template_activities, coalesce(p_plan -> 'activity_inserts', '[]'::jsonb)) r
    join public.template_phases ph on ph.id = r.template_phase_id and ph.template_id = p_template_id;
  get diagnostics v_count = row_count;
  if v_count <> v_expected then
    raise exception using errcode = 'P0001', message = 'template_plan_invalid';
  end if;

  v_expected := jsonb_array_length(coalesce(p_plan -> 'doc_inserts', '[]'::jsonb));
  insert into public.template_document_requirements (
    id, template_activity_id, name, description, is_outgoing, requirement_type, is_mandatory, order_index,
    deadline_offset_days, attachment_path, attachment_original_name, attachment_missing_at, attachment_missing_checked_at, is_active
  )
  select r.id, r.template_activity_id, r.name, r.description, coalesce(r.is_outgoing, false), r.requirement_type,
         r.is_mandatory, r.order_index, r.deadline_offset_days, r.attachment_path, r.attachment_original_name, r.attachment_missing_at,
         r.attachment_missing_checked_at, true
    from jsonb_populate_recordset(null::public.template_document_requirements, coalesce(p_plan -> 'doc_inserts', '[]'::jsonb)) r
    join public.template_activities a on a.id = r.template_activity_id
    join public.template_phases ph on ph.id = a.template_phase_id and ph.template_id = p_template_id;
  get diagnostics v_count = row_count;
  if v_count <> v_expected then
    raise exception using errcode = 'P0001', message = 'template_plan_invalid';
  end if;

  -- Actualizările: doar coloanele prezente în `set`, din lista fixă a tabelului.
  v_expected := jsonb_array_length(coalesce(p_plan -> 'phase_updates', '[]'::jsonb));
  update public.template_phases t
     set name = case when u.s ? 'name' then u.s ->> 'name' else t.name end,
         slug = case when u.s ? 'slug' then u.s ->> 'slug' else t.slug end,
         project_status_id = case when u.s ? 'project_status_id' then (u.s ->> 'project_status_id')::uuid else t.project_status_id end,
         order_index = case when u.s ? 'order_index' then (u.s ->> 'order_index')::integer else t.order_index end
    from (select (e ->> 'id')::uuid as id, e -> 'set' as s
            from jsonb_array_elements(coalesce(p_plan -> 'phase_updates', '[]'::jsonb)) e) u
   where t.id = u.id and t.template_id = p_template_id;
  get diagnostics v_count = row_count;
  if v_count <> v_expected then
    raise exception using errcode = 'P0001', message = 'template_plan_invalid';
  end if;

  v_expected := jsonb_array_length(coalesce(p_plan -> 'activity_updates', '[]'::jsonb));
  update public.template_activities t
     set name = case when u.s ? 'name' then u.s ->> 'name' else t.name end,
         order_index = case when u.s ? 'order_index' then (u.s ->> 'order_index')::integer else t.order_index end,
         default_consultant_id = case when u.s ? 'default_consultant_id' then (u.s ->> 'default_consultant_id')::uuid else t.default_consultant_id end,
         deadline_offset_days = case when u.s ? 'deadline_offset_days' then (u.s ->> 'deadline_offset_days')::integer else t.deadline_offset_days end
    from (select (e ->> 'id')::uuid as id, e -> 'set' as s
            from jsonb_array_elements(coalesce(p_plan -> 'activity_updates', '[]'::jsonb)) e) u,
         public.template_phases ph
   where t.id = u.id and ph.id = t.template_phase_id and ph.template_id = p_template_id;
  get diagnostics v_count = row_count;
  if v_count <> v_expected then
    raise exception using errcode = 'P0001', message = 'template_plan_invalid';
  end if;

  v_expected := jsonb_array_length(coalesce(p_plan -> 'doc_updates', '[]'::jsonb));
  update public.template_document_requirements t
     set name = case when u.s ? 'name' then u.s ->> 'name' else t.name end,
         description = case when u.s ? 'description' then u.s ->> 'description' else t.description end,
         is_outgoing = case when u.s ? 'is_outgoing' then (u.s ->> 'is_outgoing')::boolean else t.is_outgoing end,
         requirement_type = case when u.s ? 'requirement_type' then u.s ->> 'requirement_type' else t.requirement_type end,
         is_mandatory = case when u.s ? 'is_mandatory' then (u.s ->> 'is_mandatory')::boolean else t.is_mandatory end,
         deadline_offset_days = case when u.s ? 'deadline_offset_days' then (u.s ->> 'deadline_offset_days')::integer else t.deadline_offset_days end,
         order_index = case when u.s ? 'order_index' then (u.s ->> 'order_index')::integer else t.order_index end,
         attachment_path = case when u.s ? 'attachment_path' then u.s ->> 'attachment_path' else t.attachment_path end,
         attachment_original_name = case when u.s ? 'attachment_original_name' then u.s ->> 'attachment_original_name' else t.attachment_original_name end,
         attachment_missing_at = case when u.s ? 'attachment_missing_at' then (u.s ->> 'attachment_missing_at')::timestamptz else t.attachment_missing_at end,
         attachment_missing_checked_at = case when u.s ? 'attachment_missing_checked_at' then (u.s ->> 'attachment_missing_checked_at')::timestamptz else t.attachment_missing_checked_at end
    from (select (e ->> 'id')::uuid as id, e -> 'set' as s
            from jsonb_array_elements(coalesce(p_plan -> 'doc_updates', '[]'::jsonb)) e) u,
         public.template_activities a,
         public.template_phases ph
   where t.id = u.id and a.id = t.template_activity_id and ph.id = a.template_phase_id and ph.template_id = p_template_id;
  get diagnostics v_count = row_count;
  if v_count <> v_expected then
    raise exception using errcode = 'P0001', message = 'template_plan_invalid';
  end if;

  -- Atașamentele: cele înlocuite pleacă, apoi intră rândurile noi (ale
  -- cererilor noi și ale celor înlocuite). Toate trebuie să fie ale șablonului.
  delete from public.document_requirement_attachments att
   using public.template_document_requirements d, public.template_activities a, public.template_phases ph
   where att.template_document_requirement_id = d.id
     and d.id in (select (value #>> '{}')::uuid from jsonb_array_elements(coalesce(p_plan -> 'attachment_replacements', '[]'::jsonb)))
     and a.id = d.template_activity_id and ph.id = a.template_phase_id and ph.template_id = p_template_id;

  v_expected := jsonb_array_length(coalesce(p_plan -> 'attachment_inserts', '[]'::jsonb));
  insert into public.document_requirement_attachments (
    template_document_requirement_id, storage_path, original_name, mime_type, file_size, order_index,
    missing_at, missing_checked_at, created_by
  )
  select r.template_document_requirement_id, r.storage_path, r.original_name, r.mime_type, r.file_size,
         r.order_index, r.missing_at, r.missing_checked_at, p_actor
    from jsonb_populate_recordset(null::public.document_requirement_attachments, coalesce(p_plan -> 'attachment_inserts', '[]'::jsonb)) r
    join public.template_document_requirements d on d.id = r.template_document_requirement_id
    join public.template_activities a on a.id = d.template_activity_id
    join public.template_phases ph on ph.id = a.template_phase_id and ph.template_id = p_template_id;
  get diagnostics v_count = row_count;
  if v_count <> v_expected then
    raise exception using errcode = 'P0001', message = 'template_plan_invalid';
  end if;

  -- Scoaterile: doar elementul cel mai de sus, ca înainte (`is_active = false`).
  update public.template_phases t set is_active = false
   where t.template_id = p_template_id
     and t.id in (select (value #>> '{}')::uuid from jsonb_array_elements(coalesce(p_plan #> '{removals,phases}', '[]'::jsonb)));
  update public.template_activities t set is_active = false
    from public.template_phases ph
   where ph.id = t.template_phase_id and ph.template_id = p_template_id
     and t.id in (select (value #>> '{}')::uuid from jsonb_array_elements(coalesce(p_plan #> '{removals,activities}', '[]'::jsonb)));
  update public.template_document_requirements t set is_active = false
    from public.template_activities a, public.template_phases ph
   where a.id = t.template_activity_id and ph.id = a.template_phase_id and ph.template_id = p_template_id
     and t.id in (select (value #>> '{}')::uuid from jsonb_array_elements(coalesce(p_plan #> '{removals,docs}', '[]'::jsonb)));

  -- O singură creștere a versiunii pe salvare. La un șablon publicat, eticheta
  -- „Modificări neaplicate în proiecte” se pune în aceeași tranzacție.
  update public.project_templates
     set tree_version = tree_version + 1,
         unpropagated_changes_at = case when status = 'published' then now() else unpropagated_changes_at end
   where id = p_template_id
  returning tree_version into v_version;

  return v_version;
end
$fn$;

revoke all on function public.apply_template_save(uuid, integer, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.apply_template_save(uuid, integer, uuid, jsonb) to service_role;
