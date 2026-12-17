/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from 'next/server'
import { templateNameErrorResponse } from '@/app/api/_utils/template-name'
import { userLifecycleConflict } from '@/app/api/_utils/user-lifecycle'
import { buildCopyName } from '@/lib/duplicate-name'
import { normalizeTemplateName } from '@/lib/template-name'
import { createClient } from '@supabase/supabase-js'
import { requireTemplateManager } from '@/app/api/_utils/auth'
import { logAction } from '@/app/api/_utils/audit'
import { copyStorageObject, templateAttachmentPath } from '@/app/api/_utils/attachment-storage'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

/**
 * Calea veche `attachment_path`, copiată în obiect propriu. Sursa lipsă se
 * tolerează — copia o moștenește, ca marcajul de fișier lipsă să rămână
 * vizibil; orice altă eroare oprește duplicarea.
 */
async function copyLegacyTemplatePath(
  fromPath: string,
  originalName: string | null | undefined,
): Promise<string> {
  const copy = await copyStorageObject(supabaseAdmin, fromPath, templateAttachmentPath(originalName))
  if (!copy.path && copy.reason === 'failed') {
    throw new Error(`Nu am putut copia fișierul-model "${originalName ?? fromPath}".`)
  }
  return copy.path ?? fromPath
}

interface RouteParams {
  params: Promise<{ templateId: string }>
}

// POST /api/admin/templates/[templateId]/duplicate
export async function POST(req: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireTemplateManager(req)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const { templateId } = await params

    const { data: original, error: fetchError } = await supabaseAdmin
      .from('project_templates')
      .select('*')
      .eq('id', templateId)
      .single()

    if (fetchError || !original) {
      return NextResponse.json({ error: 'Template negăsit' }, { status: 404 })
    }

    let newSlug = `${original.slug}-copy`
    let counter = 1
    while (true) {
      const { data: existing } = await supabaseAdmin
        .from('project_templates')
        .select('id')
        .eq('slug', newSlug)
        .single()
      
      if (!existing) break
      newSlug = `${original.slug}-copy-${counter}`
      counter++
    }

    // Copia își ia un nume liber, „X (copie)”, „X (copie 2)”, nu încă un
    // „(Copie)” lipit de coadă (Z-01): numele șabloanelor sunt unice (D10).
    const { data: allTemplates, error: namesError } = await supabaseAdmin
      .from('project_templates')
      .select('name')
    if (namesError) throw namesError
    const copyName = buildCopyName(original.name, (allTemplates ?? []).map(template => template.name), normalizeTemplateName)

    const { data: newTemplate, error: createError } = await supabaseAdmin
      .from('project_templates')
      .insert({
        name: copyName,
        slug: newSlug,
        description: original.description,
        measure_id: original.measure_id,
        // Termenele relative (#152) se copiază cu tot cu ancora lor.
        deadline_anchor: original.deadline_anchor ?? 'start',
        is_default: false,
        is_active: true,
        status: 'draft',
        created_by: auth.profile.id
      })
      .select()
      .single()

    if (createError) throw createError

    const { data: phases } = await supabaseAdmin
      .from('template_phases')
      .select('*')
      .eq('template_id', templateId)
      .order('order_index')

    for (const phase of phases || []) {
      const { data: newPhase } = await supabaseAdmin
        .from('template_phases')
        .insert({
          template_id: newTemplate.id,
          project_status_id: phase.project_status_id,
          name: phase.name,
          slug: phase.slug,
          description: phase.description,
          order_index: phase.order_index,
          estimated_days: phase.estimated_days,
          is_active: true
        })
        .select()
        .single()

      if (!newPhase) continue

      const { data: activities } = await supabaseAdmin
        .from('template_activities')
        .select('*')
        .eq('template_phase_id', phase.id)
        .order('order_index')

      for (const activity of activities || []) {
        const { data: newActivity } = await supabaseAdmin
          .from('template_activities')
          .insert({
            template_phase_id: newPhase.id,
            name: activity.name,
            description: activity.description,
            order_index: activity.order_index,
            estimated_days: activity.estimated_days,
            deadline_offset_days: activity.deadline_offset_days ?? null,
            is_active: true
          })
          .select()
          .single()

        if (!newActivity) continue

        const { data: docs } = await supabaseAdmin
          .from('template_document_requirements')
          .select('*, attachments:document_requirement_attachments(id, storage_path, original_name, mime_type, file_size, order_index, missing_at, missing_checked_at)')
          .eq('template_activity_id', activity.id)
          .eq('is_active', true)
          .order('order_index')

        for (const doc of docs || []) {
          // Fiecare fișier-model al copiei primește obiect propriu în storage.
          // Altfel copia și originalul arată spre același obiect, iar ștergerea
          // modelului de pe unul îl rupe pe celălalt.
          const attachments = await Promise.all((doc.attachments ?? [])
            .slice()
            .sort((a: any, b: any) => (a.order_index ?? 0) - (b.order_index ?? 0))
            .map(async (attachment: any) => {
              const copy = await copyStorageObject(
                supabaseAdmin,
                attachment.storage_path,
                templateAttachmentPath(attachment.original_name),
              )
              // Sursa lipsă se tolerează — copia moștenește calea și marcajul.
              // Orice altă eroare oprește: pe obiectul originalului n-are voie
              // să rămână, fiindcă ștergerea de pe unul l-ar rupe pe celălalt.
              if (!copy.path && copy.reason === 'failed') {
                throw new Error(`Nu am putut copia fișierul-model "${attachment.original_name ?? attachment.storage_path}".`)
              }
              return { ...attachment, storage_path: copy.path ?? attachment.storage_path }
            }))
          const legacyPath = attachments.length === 0 && doc.attachment_path
            ? await copyLegacyTemplatePath(doc.attachment_path, doc.attachment_original_name)
            : null
          const firstPath = attachments[0]?.storage_path ?? legacyPath

          const { data: newDoc } = await supabaseAdmin
            .from('template_document_requirements')
            .insert({
              template_activity_id: newActivity.id,
              name: doc.name,
              description: doc.description,
              is_mandatory: doc.is_mandatory,
              requirement_type: doc.requirement_type,
              order_index: doc.order_index,
              attachment_path: firstPath,
              attachment_original_name: attachments[0]?.original_name ?? doc.attachment_original_name,
              is_outgoing: Boolean(doc.is_outgoing),
              deadline_offset_days: doc.deadline_offset_days ?? null,
              is_active: true,
            })
            .select('id')
            .single()

          if (newDoc && attachments.length) {
            await supabaseAdmin
              .from('document_requirement_attachments')
              .insert(attachments.map((attachment: any, index: number) => ({
                template_document_requirement_id: newDoc.id,
                storage_path: attachment.storage_path,
                original_name: attachment.original_name,
                mime_type: attachment.mime_type,
                file_size: attachment.file_size,
                order_index: index,
                missing_at: attachment.missing_at,
                missing_checked_at: attachment.missing_checked_at,
                created_by: auth.profile.id,
              })))
          }
        }
      }
    }

    await logAction({
      actorId: auth.profile.id,
      actionType: 'create',
      entityType: 'template',
      entityId: newTemplate.id,
      entityName: newTemplate.name,
      newValues: {
        source_template_id: templateId,
        source_template_name: original.name,
        name: newTemplate.name,
        slug: newTemplate.slug,
      },
      description: `Duplicare sablon ${original.name} -> ${newTemplate.name}`,
      request: req,
    })

    return NextResponse.json({ template: newTemplate }, { status: 201 })
  } catch (error: any) {
    const conflict = userLifecycleConflict(error)
    if (conflict) return NextResponse.json(conflict.body, { status: conflict.status })
    const nameError = templateNameErrorResponse(error)
    if (nameError) return nameError
    console.error('POST /api/admin/templates/[templateId]/duplicate error:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
