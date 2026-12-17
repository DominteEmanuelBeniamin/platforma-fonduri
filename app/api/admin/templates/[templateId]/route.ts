/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from 'next/server'
import { templateNameErrorResponse, templateNameRefusal } from '@/app/api/_utils/template-name'
import { createClient } from '@supabase/supabase-js'
import { requireTemplateAccess, requireTemplateManager } from '@/app/api/_utils/auth'
import { computeDiff, logAction } from '@/app/api/_utils/audit'
import { loadTemplateTree } from '@/app/api/_utils/template-tree'
import { userLifecycleConflict } from '@/app/api/_utils/user-lifecycle'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

interface RouteParams {
  params: Promise<{ templateId: string }>
}

// GET /api/admin/templates/[templateId]
export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const { templateId } = await params
    const auth = await requireTemplateAccess(req, templateId, 'read')
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })

    const template = await loadTemplateTree(
      supabaseAdmin,
      templateId,
      '*, measure:program_measures(name, program:programs(name))',
    )

    if (!template) {
      return NextResponse.json({ error: 'Template negăsit' }, { status: 404 })
    }

    return NextResponse.json({ template })
  } catch (error: any) {
    console.error('GET /api/admin/templates/[templateId] error:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}

// PATCH /api/admin/templates/[templateId]
export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const { templateId } = await params
    const body = await req.json()
    const { name, slug, description, measure_id, is_default, is_active, status } = body

    if (status !== undefined && status !== 'published') {
      return NextResponse.json({ error: 'Un template publicat nu poate reveni la ciornă' }, { status: 400 })
    }

    const auth = await requireTemplateAccess(req, templateId, status !== undefined ? 'publish' : 'edit')
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })

    // Dezactivarea și „implicit” schimbă ce văd toți la crearea unui proiect:
    // rămân la admin, oricine altcineva ar avea drept de editare.
    if ((is_default !== undefined || is_active !== undefined) && auth.profile.role !== 'admin') {
      return NextResponse.json(
        { error: 'Doar adminul poate dezactiva un șablon sau îl poate face implicit' },
        { status: 403 }
      )
    }

    if (name !== undefined) {
      const nameTaken = await templateNameRefusal(supabaseAdmin, name, templateId)
      if (nameTaken) return nameTaken
    }

    const updateData: Record<string, any> = {}
    if (name !== undefined) updateData.name = name
    if (slug !== undefined) updateData.slug = slug
    if (description !== undefined) updateData.description = description
    if (measure_id !== undefined) updateData.measure_id = measure_id
    if (is_default !== undefined) updateData.is_default = is_default
    if (is_active !== undefined) updateData.is_active = is_active
    if (status !== undefined) {
      updateData.status = status
      // Un șablon abia publicat n-are încă proiecte în care să fie aplicat.
      updateData.unpropagated_changes_at = null
    }

    const { data: before, error: beforeError } = await supabaseAdmin
      .from('project_templates')
      .select('*')
      .eq('id', templateId)
      .maybeSingle()
    if (beforeError) throw beforeError
    if (!before) return NextResponse.json({ error: 'Template negăsit' }, { status: 404 })

    const { data: template, error } = await supabaseAdmin
      .from('project_templates')
      .update(updateData)
      .eq('id', templateId)
      .select()
      .single()

    if (error) throw error

    // Numele, descrierea și publicarea sunt conținut: un editor deschis pe
    // versiunea veche trebuie să afle (#150, D5). `is_active`, `is_default`
    // și `measure_id` nu ating arborele, deci nu cresc versiunea.
    if (name !== undefined || description !== undefined || status !== undefined) {
      const { data: version, error: versionError } = await supabaseAdmin
        .rpc('bump_template_tree_version', { p_template_id: templateId })
      if (versionError) throw versionError
      if (typeof version === 'number') template.tree_version = version
    }

    const diff = computeDiff(before, updateData)
    if (!diff.isEmpty) {
      await logAction({
        actorId: auth.profile.id,
        actionType: diff.changedKeys.includes('status') ? 'publish' : 'update',
        entityType: 'template',
        entityId: templateId,
        entityName: template.name,
        oldValues: diff.oldValues,
        newValues: diff.newValues,
        description: diff.changedKeys.includes('status')
          ? `Publicare sablon "${template.name}"`
          : `Modificare sablon "${template.name}" (${diff.changedKeys.join(', ')})`,
        request: req,
      })
    }

    return NextResponse.json({ template })
  } catch (error: any) {
    const conflict = userLifecycleConflict(error)
    if (conflict) return NextResponse.json(conflict.body, { status: conflict.status })
    const nameError = templateNameErrorResponse(error)
    if (nameError) return nameError
    console.error('PATCH /api/admin/templates/[templateId] error:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}

// DELETE /api/admin/templates/[templateId]
export async function DELETE(req: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireTemplateManager(req)
    if (!auth.ok) {
      const error = auth.status === 403 ? 'Doar adminii și consultanții seniori pot șterge template-uri' : auth.error
      return NextResponse.json({ error }, { status: auth.status })
    }

    const { templateId } = await params

    const { data: before } = await supabaseAdmin
      .from('project_templates')
      .select('*')
      .eq('id', templateId)
      .maybeSingle()

    if (!before) {
      return NextResponse.json({ error: 'Template negăsit' }, { status: 404 })
    }

    const { data: linkedProjects, count: linkedProjectsCount, error: linkedProjectsError } = await supabaseAdmin
      .from('projects')
      .select('id, title', { count: 'exact' })
      .eq('template_id', templateId)
      .range(0, 4)

    if (linkedProjectsError) throw linkedProjectsError

    if ((linkedProjectsCount ?? 0) > 0) {
      const projectNames = (linkedProjects ?? [])
        .map(project => `"${project.title || project.id}"`)
        .join(', ')
      const suffix = (linkedProjectsCount ?? 0) > (linkedProjects?.length ?? 0)
        ? ` și încă ${(linkedProjectsCount ?? 0) - (linkedProjects?.length ?? 0)}`
        : ''

      return NextResponse.json(
        {
          error: `Template-ul "${before.name}" nu poate fi șters deoarece este folosit de ${linkedProjectsCount} proiect(e): ${projectNames}${suffix}. Elimină sau schimbă template-ul de pe proiectele respective înainte de ștergere.`,
          code: 'template_in_use',
          project_count: linkedProjectsCount,
          projects: linkedProjects ?? [],
        },
        { status: 409 }
      )
    }

    // Ștergerea va fi cascade datorită ON DELETE CASCADE
    const { error } = await supabaseAdmin
      .from('project_templates')
      .delete()
      .eq('id', templateId)

    if (error) throw error

    await logAction({
      actorId: auth.profile.id,
      actionType: 'delete',
      entityType: 'template',
      entityId: templateId,
      entityName: before?.name ?? templateId,
      oldValues: before ?? null,
      description: `Stergere sablon ${before?.name ?? templateId}`,
      request: req,
    })

    return NextResponse.json({ success: true })
  } catch (error: any) {
    console.error('DELETE /api/admin/templates/[templateId] error:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
