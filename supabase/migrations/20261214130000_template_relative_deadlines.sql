-- #152, faza 3: termene relative în șabloane.
--
-- Șablonul are o singură ancoră: începutul proiectului (`start`) sau
-- data-limită, de exemplu depunerea (`end`). Activitățile și cererile din
-- șablon pot avea un număr de zile față de ancoră: pozitiv după început,
-- negativ înainte de data-limită. Termenul se calculează doar la importul în
-- proiect, când cineva dă data de referință; fără ea, importul merge ca azi.
-- `estimated_days` rămâne ce era: o durată estimată, nu un termen.

alter table public.project_templates
  add column if not exists deadline_anchor text not null default 'start';

alter table public.project_templates
  drop constraint if exists project_templates_deadline_anchor_check;
alter table public.project_templates
  add constraint project_templates_deadline_anchor_check
  check (deadline_anchor in ('start', 'end'));

alter table public.template_activities
  add column if not exists deadline_offset_days integer;

alter table public.template_activities
  drop constraint if exists template_activities_deadline_offset_days_check;
alter table public.template_activities
  add constraint template_activities_deadline_offset_days_check
  check (deadline_offset_days is null or deadline_offset_days between -3650 and 3650);

alter table public.template_document_requirements
  add column if not exists deadline_offset_days integer;

alter table public.template_document_requirements
  drop constraint if exists template_document_requirements_deadline_offset_days_check;
alter table public.template_document_requirements
  add constraint template_document_requirements_deadline_offset_days_check
  check (deadline_offset_days is null or deadline_offset_days between -3650 and 3650);

comment on column public.project_templates.deadline_anchor is
  'De la ce dată se calculează termenele relative la import: start = începutul proiectului, end = data-limită (de exemplu, depunerea).';
comment on column public.template_activities.deadline_offset_days is
  'Zile față de ancora șablonului: pozitiv = după început, negativ = înainte de data-limită. Null = fără termen calculat.';
comment on column public.template_document_requirements.deadline_offset_days is
  'Zile față de ancora șablonului: pozitiv = după început, negativ = înainte de data-limită. Null = fără termen calculat.';
