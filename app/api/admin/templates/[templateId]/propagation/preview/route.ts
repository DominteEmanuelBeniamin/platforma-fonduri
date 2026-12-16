/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/app/api/_utils/auth'
import { loadTemplateTree } from '@/app/api/_utils/template-tree'
import { mapWithConcurrency } from '@/lib/template-tree'
import { buildProjectPreview, needsPropagation } from '@/app/api/_utils/propagation-preview'
import { isProjectActive } from '@/lib/project-lifecycle'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// Fiecare proiect face 3 cereri; le limităm ca să nu sufocăm pool-ul.
const PROJECT_CONCURRENCY = 5

interface RouteParams {
  params: Promise<{ templateId: string }>
}

export async function POST(req: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireAdmin(req)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const { templateId } = await params
    const template = await loadTemplateTree(supabaseAdmin, templateId, 'id, name, status, unpropagated_changes_at')

    if (!template) {
      return NextResponse.json({ error: 'Template negăsit' }, { status: 404 })
    }
    if (template.status !== 'published') {
      return NextResponse.json({ error: 'Preview-ul de propagare este permis doar pentru template-uri publicate' }, { status: 400 })
    }

    const { data: projects, error: projectsError } = await supabaseAdmin
      .from('projects')
      .select('id, title, lifecycle_status')
      .eq('template_id', templateId)
      .order('created_at', { ascending: false })

    if (projectsError) throw projectsError

    const projectPreviews = await mapWithConcurrency(
      projects ?? [],
      PROJECT_CONCURRENCY,
      project => buildProjectPreview(supabaseAdmin, project, template),
    )
    const eligible = projectPreviews.filter(project => project.eligible)
    const ineligible = projectPreviews.filter(project => !project.eligible)
    const pending = projectPreviews.some((preview, index) =>
      isProjectActive((projects ?? [])[index]) && needsPropagation(preview))
    let cleared = false
    if (!pending && template.unpropagated_changes_at) {
      const { data, error } = await supabaseAdmin.from('project_templates')
        .update({ unpropagated_changes_at: null })
        .eq('id', templateId)
        .eq('unpropagated_changes_at', template.unpropagated_changes_at)
        .select('id')
      if (error) throw error
      cleared = (data?.length ?? 0) > 0
    }
    const additionTotals = eligible.reduce(
      (acc, project) => {
        acc.phases += project.totals.phases
        acc.activities += project.totals.activities
        acc.document_requests += project.totals.document_requests
        return acc
      },
      { phases: 0, activities: 0, document_requests: 0 }
    )

    return NextResponse.json({
      template: { id: template.id, name: template.name },
      cleared,
      eligible,
      ineligible,
      totals: {
        ...additionTotals,
        candidate_projects: projectPreviews.length,
        eligible_projects: eligible.length,
        ineligible_projects: ineligible.length,
      },
    })
  } catch (error: any) {
    console.error('POST propagation preview error:', error)
    return NextResponse.json({ error: error.message ?? 'Server error' }, { status: 500 })
  }
}
