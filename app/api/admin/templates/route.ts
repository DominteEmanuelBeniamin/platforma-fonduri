/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { canReadTemplate, requireProfile } from '@/app/api/_utils/auth'
import { logAction } from '@/app/api/_utils/audit'
import { loadTemplateTree, loadTemplateTrees } from '@/app/api/_utils/template-tree'
import { isUuid } from '@/app/api/_utils/template-duplication'
import { saveTemplateTree, TemplateSaveError, templateSaveErrorResponse } from '@/app/api/_utils/template-save'
import { templateNameErrorResponse, templateNameRefusal } from '@/app/api/_utils/template-name'
import { userLifecycleConflict } from '@/app/api/_utils/user-lifecycle'
import { isDeadlineAnchor } from '@/lib/template-deadlines'
import { buildProjectPreview } from '@/app/api/_utils/propagation-preview'
import { mapWithConcurrency } from '@/lib/template-tree'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// GET /api/admin/templates
export async function GET(req: NextRequest) {
  try {
    const auth = await requireProfile(req)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    if (!canReadTemplate(auth.profile.role)) {
      return NextResponse.json({ error: 'Forbidden: template access denied' }, { status: 403 })
    }

    // Arborele vine într-un număr constant de cereri. GET-ul nu mai verifică
    // atașamentele în storage și nu mai scrie nimic: starea „lipsă” se
    // actualizează la upload și la propagare.
    const templates = await loadTemplateTrees(supabaseAdmin, null, `${TEMPLATE_SELECT}, linked_projects:projects(id,title,lifecycle_status)`)

    // O modificare nu are unde să fie propagată dacă șablonul nu este folosit.
    // Păstrăm marcajul în baza de date, dar nu afișăm o avertizare falsă.
    await mapWithConcurrency(templates, 3, async template => {
      const projects = template.linked_projects ?? []
      if (projects.length === 0) template.unpropagated_changes_at = null
      else if (auth.profile.role === 'admin' && template.status === 'published' && !template.unpropagated_changes_at) {
        const previews = await mapWithConcurrency(projects, 5, project => buildProjectPreview(supabaseAdmin, project, template))
        if (previews.some(project => !project.eligible || Object.values(project.totals).some(value => Number(value) > 0))) {
          template.unpropagated_changes_at = new Date().toISOString()
        }
      }
      delete template.linked_projects
    })

    return NextResponse.json({ templates })
  } catch (error: any) {
    console.error('GET /api/admin/templates error:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}

const TEMPLATE_SELECT = '*, measure:program_measures(name, program:programs(name))'

// POST /api/admin/templates
// Cu `phases` în corp, șablonul se creează împreună cu tot arborele, într-o
// singură cerere; dacă arborele nu se poate salva, șablonul gol nu rămâne.
//
// Editorul trimite și `id`-ul ciornei, generat în browser la deschidere
// (#150, D8): o cerere repetată (răspunsul s-a pierdut pe drum) întoarce
// șablonul deja creat, fără 409 pe nume și fără audit dublu.
export async function POST(req: NextRequest) {
  let createdTemplateId: string | null = null
  let requested: { id: string; actorId: string } | null = null
  try {
    const auth = await requireProfile(req)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    if (!canReadTemplate(auth.profile.role)) {
      return NextResponse.json({ error: 'Forbidden: template access denied' }, { status: 403 })
    }

    const body = await req.json()
    const { id, name, slug, description, measure_id, is_default } = body

    if (!name || !slug) {
      return NextResponse.json({ error: 'Numele și slug-ul sunt obligatorii' }, { status: 400 })
    }
    const deadlineAnchor = body.deadline_anchor ?? 'start'
    if (!isDeadlineAnchor(deadlineAnchor)) {
      return NextResponse.json({ error: 'Termenele se pot raporta doar la începutul proiectului sau la data-limită.' }, { status: 400 })
    }
    if (id !== undefined && !isUuid(id)) {
      return NextResponse.json({ error: 'Identificatorul șablonului este invalid.' }, { status: 400 })
    }

    if (id) {
      requested = { id, actorId: auth.profile.id }
      const { data: existing, error: existingError } = await supabaseAdmin
        .from('project_templates')
        .select('id, created_by')
        .eq('id', id)
        .maybeSingle()
      if (existingError) throw existingError
      if (existing) {
        if (existing.created_by !== auth.profile.id) {
          const message = 'Identificatorul șablonului este deja folosit.'
          return NextResponse.json({ code: 'template_id_taken', error: message, message }, { status: 409 })
        }
        const template = await loadTemplateTree(supabaseAdmin, id, TEMPLATE_SELECT)
        return NextResponse.json({ template, tree_version: template?.tree_version, existing: true }, { status: 200 })
      }
    }

    const nameTaken = await templateNameRefusal(supabaseAdmin, name)
    if (nameTaken) return nameTaken

    // Slug-ul e un identificator intern: unul ocupat primește sufix, nu o eroare.
    const { data: slugRows, error: slugError } = await supabaseAdmin
      .from('project_templates')
      .select('slug')
      .like('slug', `${String(slug).replace(/[\\%_]/g, '\\$&')}%`)
    if (slugError) throw slugError
    const takenSlugs = new Set((slugRows ?? []).map(row => row.slug))
    let uniqueSlug = String(slug)
    for (let n = 2; takenSlugs.has(uniqueSlug); n++) uniqueSlug = `${slug}-${n}`

    const { data: template, error } = await supabaseAdmin
      .from('project_templates')
      .insert({
        ...(id ? { id } : {}),
        name,
        slug: uniqueSlug,
        description: description || null,
        measure_id: measure_id || null,
        is_default: is_default || false,
        deadline_anchor: deadlineAnchor,
        is_active: true,
        status: 'draft',
        created_by: auth.profile.id
      })
      .select()
      .single()

    if (error) throw error
    createdTemplateId = template.id

    const tree = Array.isArray(body.phases)
      ? await saveTemplateTree(supabaseAdmin, template.id, { name, description, deadline_anchor: deadlineAnchor, phases: body.phases }, {
          actorId: auth.profile.id,
          request: req,
          baseVersion: template.tree_version,
          templateSelect: TEMPLATE_SELECT,
        })
      : null

    await logAction({
      actorId: auth.profile.id,
      actionType: 'create',
      entityType: 'template',
      entityId: template.id,
      entityName: template.name,
      newValues: {
        name: template.name,
        slug: template.slug,
        description: template.description,
        measure_id: template.measure_id,
        is_default: template.is_default,
        deadline_anchor: template.deadline_anchor,
      },
      description: `Creare sablon ${template.name}`,
      request: req,
    })

    const saved = tree ?? template
    return NextResponse.json({ template: saved, tree_version: saved.tree_version }, { status: 201 })
  } catch (error: any) {
    if (createdTemplateId) {
      await supabaseAdmin.from('project_templates').delete().eq('id', createdTemplateId)
    }
    // Aceeași ciornă trimisă de două ori în paralel (o reîncercare după un
    // timeout): a doua cerere găsește cheia luată și întoarce ce a creat prima.
    if (requested && !createdTemplateId && error?.code === '23505' && /project_templates_pkey/.test(String(error.message ?? ''))) {
      const { data: existing } = await supabaseAdmin.from('project_templates').select('created_by').eq('id', requested.id).maybeSingle()
      if (existing?.created_by === requested.actorId) {
        const template = await loadTemplateTree(supabaseAdmin, requested.id, TEMPLATE_SELECT)
        return NextResponse.json({ template, tree_version: template?.tree_version, existing: true }, { status: 200 })
      }
    }
    const conflict = userLifecycleConflict(error)
    if (conflict) return NextResponse.json(conflict.body, { status: conflict.status })
    const nameError = templateNameErrorResponse(error)
    if (nameError) return nameError
    if (error instanceof TemplateSaveError) return templateSaveErrorResponse(error)
    console.error('POST /api/admin/templates error:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
