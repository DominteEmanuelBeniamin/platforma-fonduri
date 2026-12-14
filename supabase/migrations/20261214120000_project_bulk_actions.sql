-- #152: acțiunile în bloc din tabelul proiectului (termen, responsabil,
-- publicare, „Anulează”). Planul se calculează în aplicație
-- (lib/project-bulk-plan.ts), cu aceleași reguli ca rutele pentru un singur
-- element; funcția de aici doar îl aplică, într-o singură tranzacție.
--
-- Fiecare actualizare vine cu o gardă: valoarea de dinainte (termen,
-- responsabil), `visibility = 'draft'` la publicare, starea care nu trebuie să
-- fie atinsă între timp (`completed`, `closed`). O gardă ratată oprește tot
-- lotul (BULK_GUARD_FAILED → 409 în rută), în afară de „Anulează”, unde
-- actualizările sunt `soft`: ce s-a schimbat între timp se sare și se raportează.
--
-- Coloanele se scriu una câte una, doar cele cerute: un `UPDATE` care ar lista
-- și `assigned_to` neschimbat ar porni triggerele `role_switch_guard_*` pe un
-- rând publicat cu un responsabil între timp dezactivat, deși lotul pune doar
-- un termen. Rutele pentru un singur element se poartă la fel.

CREATE OR REPLACE FUNCTION public.apply_project_bulk(
  p_project_id uuid,
  p_actor_id uuid,
  p_batch_id uuid,
  p_updates jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_item jsonb;
  v_kind text;
  v_id uuid;
  v_set jsonb;
  v_guard jsonb;
  v_soft boolean;
  v_keys text[] := ARRAY[]::text[];
  v_key text;
  v_field text;
  v_lifecycle text;
  v_visibility text;
  v_deadline timestamptz;
  v_assignee uuid;
  v_status text;
  v_failed text;
  v_assignees uuid[] := ARRAY[]::uuid[];
  v_applied jsonb := '[]'::jsonb;
  v_skipped jsonb := '[]'::jsonb;
BEGIN
  -- Aceeași ordine a blocărilor ca celelalte RPC-uri #105 și ca scrierile
  -- directe (triggerele `issue105_account_lock` / `z_role_switch_serialize`):
  -- întâi blocările consultative, abia apoi rândurile.
  PERFORM pg_advisory_xact_lock_shared(105, 1);
  PERFORM pg_advisory_xact_lock(105, 2);

  IF p_project_id IS NULL OR p_actor_id IS NULL OR p_batch_id IS NULL
     OR p_updates IS NULL OR jsonb_typeof(p_updates) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_updates) = 0 OR jsonb_array_length(p_updates) > 2000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_BULK';
  END IF;

  -- Forma fiecărei actualizări, înainte de orice scriere.
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates) AS items(value) LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object'
       OR (v_item ->> 'kind') IS NULL OR (v_item ->> 'kind') NOT IN ('phase', 'activity', 'request')
       OR jsonb_typeof(v_item -> 'id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_item -> 'set') IS DISTINCT FROM 'object'
       OR (v_item ? 'guard' AND jsonb_typeof(v_item -> 'guard') IS DISTINCT FROM 'object')
       OR (v_item ? 'soft' AND jsonb_typeof(v_item -> 'soft') IS DISTINCT FROM 'boolean') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_BULK';
    END IF;
    IF (SELECT count(*) FROM jsonb_object_keys(v_item -> 'set')) = 0
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_item -> 'set') AS k(name) WHERE k.name NOT IN ('deadline_at', 'assigned_to', 'visibility'))
       OR ((v_item -> 'set') ? 'visibility' AND (v_item -> 'set' ->> 'visibility') IS DISTINCT FROM 'published')
       OR ((v_item ->> 'kind') = 'phase' AND EXISTS (SELECT 1 FROM jsonb_object_keys(v_item -> 'set') AS k(name) WHERE k.name <> 'visibility')) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_BULK';
    END IF;
    BEGIN
      v_id := (v_item ->> 'id')::uuid;
      IF (v_item -> 'set') ? 'assigned_to' AND (v_item -> 'set' ->> 'assigned_to') IS NOT NULL THEN
        v_assignees := array_append(v_assignees, (v_item -> 'set' ->> 'assigned_to')::uuid);
      END IF;
      IF (v_item -> 'set') ? 'deadline_at' THEN
        v_deadline := (v_item -> 'set' ->> 'deadline_at')::timestamptz;
      END IF;
    EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_BULK';
    END;
    v_key := (v_item ->> 'kind') || ':' || v_id::text;
    IF v_key = ANY(v_keys) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_BULK';
    END IF;
    v_keys := array_append(v_keys, v_key);
  END LOOP;

  -- Proiectul încheiat se poate doar consulta (decizia din 8 octombrie 2026).
  SELECT lifecycle_status INTO v_lifecycle FROM public.projects WHERE id = p_project_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'BULK_NOT_FOUND',
      DETAIL = jsonb_build_object('kind', 'project', 'id', p_project_id)::text;
  END IF;
  IF v_lifecycle IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'PROJECT_CLOSED';
  END IF;

  -- Ca la importul de șablon: o dezactivare a unui responsabil așteaptă până
  -- se termină verificările și scrierile lotului.
  PERFORM profile.id
  FROM public.profiles AS profile
  WHERE profile.id = p_actor_id OR profile.id = ANY(v_assignees)
  ORDER BY profile.id
  FOR SHARE OF profile;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates) AS items(value) LOOP
    v_kind := v_item ->> 'kind';
    v_id := (v_item ->> 'id')::uuid;
    v_set := v_item -> 'set';
    v_guard := coalesce(v_item -> 'guard', '{}'::jsonb);
    v_soft := coalesce((v_item ->> 'soft')::boolean, false);
    v_failed := NULL;

    -- Rândul se citește doar din proiectul cerut și se blochează până la commit.
    IF v_kind = 'phase' THEN
      SELECT phase.visibility, NULL::timestamptz, NULL::uuid, phase.status
        INTO v_visibility, v_deadline, v_assignee, v_status
      FROM public.project_phases AS phase
      WHERE phase.id = v_id AND phase.project_id = p_project_id
      FOR UPDATE;
    ELSIF v_kind = 'activity' THEN
      SELECT activity.visibility, activity.deadline_at, activity.assigned_to, activity.status
        INTO v_visibility, v_deadline, v_assignee, v_status
      FROM public.project_activities AS activity
      JOIN public.project_phases AS phase ON phase.id = activity.phase_id
      WHERE activity.id = v_id AND phase.project_id = p_project_id
      FOR UPDATE OF activity;
    ELSE
      SELECT request.visibility, request.deadline_at, request.assigned_to, request.status
        INTO v_visibility, v_deadline, v_assignee, v_status
      FROM public.document_requirements AS request
      WHERE request.id = v_id AND request.project_id = p_project_id AND request.deleted_at IS NULL
      FOR UPDATE;
    END IF;
    IF NOT FOUND THEN
      IF v_soft THEN
        v_skipped := v_skipped || jsonb_build_array(jsonb_build_object('kind', v_kind, 'id', v_id, 'field', 'row'));
        CONTINUE;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'BULK_NOT_FOUND',
        DETAIL = jsonb_build_object('kind', v_kind, 'id', v_id)::text;
    END IF;

    -- Gărzile: valoarea de dinainte, comparată cu `is not distinct from`.
    IF v_guard ? 'visibility' AND v_visibility IS DISTINCT FROM (v_guard ->> 'visibility') THEN
      v_failed := 'visibility';
    ELSIF v_guard ? 'deadline_at' AND v_deadline IS DISTINCT FROM (v_guard ->> 'deadline_at')::timestamptz THEN
      v_failed := 'deadline_at';
    ELSIF v_guard ? 'assigned_to' AND v_assignee IS DISTINCT FROM (v_guard ->> 'assigned_to')::uuid THEN
      v_failed := 'assigned_to';
    ELSIF v_guard ? 'status_not' AND coalesce(v_status, '') = (v_guard ->> 'status_not') THEN
      v_failed := 'status';
    END IF;
    IF v_failed IS NOT NULL THEN
      IF v_soft THEN
        v_skipped := v_skipped || jsonb_build_array(jsonb_build_object('kind', v_kind, 'id', v_id, 'field', v_failed));
        CONTINUE;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'BULK_GUARD_FAILED',
        DETAIL = jsonb_build_object('kind', v_kind, 'id', v_id, 'field', v_failed)::text;
    END IF;

    FOR v_field IN SELECT name FROM jsonb_object_keys(v_set) AS k(name) ORDER BY name LOOP
      IF v_kind = 'phase' THEN
        UPDATE public.project_phases SET visibility = 'published' WHERE id = v_id;
      ELSIF v_kind = 'activity' THEN
        IF v_field = 'deadline_at' THEN
          UPDATE public.project_activities SET deadline_at = (v_set ->> 'deadline_at')::timestamptz WHERE id = v_id;
        ELSIF v_field = 'assigned_to' THEN
          -- Autorul călătorește cu rândul: triggerul de notificare rulează fără
          -- `auth.uid()` și îl citește din `assigned_by`, ca ruta de activitate.
          UPDATE public.project_activities
          SET assigned_to = (v_set ->> 'assigned_to')::uuid, assigned_by = p_actor_id, updated_at = now()
          WHERE id = v_id;
        ELSE
          UPDATE public.project_activities SET visibility = 'published' WHERE id = v_id;
        END IF;
      ELSE
        IF v_field = 'deadline_at' THEN
          UPDATE public.document_requirements SET deadline_at = (v_set ->> 'deadline_at')::timestamptz WHERE id = v_id;
        ELSIF v_field = 'assigned_to' THEN
          UPDATE public.document_requirements
          SET assigned_to = (v_set ->> 'assigned_to')::uuid, assigned_by = p_actor_id, assigned_at = now()
          WHERE id = v_id;
        ELSE
          UPDATE public.document_requirements SET visibility = 'published' WHERE id = v_id;
        END IF;
      END IF;
    END LOOP;
    v_applied := v_applied || jsonb_build_array(jsonb_build_object('kind', v_kind, 'id', v_id));
  END LOOP;

  RETURN jsonb_build_object('batch_id', p_batch_id, 'applied', v_applied, 'skipped', v_skipped);
END
$function$;

REVOKE ALL ON FUNCTION public.apply_project_bulk(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_project_bulk(uuid, uuid, uuid, jsonb) TO service_role;

COMMENT ON FUNCTION public.apply_project_bulk(uuid, uuid, uuid, jsonb) IS
  '#152: aplică într-o tranzacție planul unei acțiuni în bloc din tabelul proiectului. Doar service_role.';
