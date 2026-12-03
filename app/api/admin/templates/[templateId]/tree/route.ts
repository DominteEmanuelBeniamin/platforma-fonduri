/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireTemplateAccess } from '@/app/api/_utils/auth'
import { saveTemplateTree, TemplateSaveError, templateSaveErrorResponse } from '@/app/api/_utils/template-save'
import { templateNameErrorResponse, templateNameRefusal } from '@/app/api/_utils/template-name'
import { userLifecycleConflict } from '@/app/api/_utils/user-lifecycle'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

const TEMPLATE_SELECT = '*, measure:program_measures(name, program:programs(name))'

interface RouteParams {
  params: Promise<{ templateId: string }>
}

// PUT /api/admin/templates/[templateId]/tree
// Salvează numele, descrierea și tot arborele (faze, activități, documente)
// dintr-o singură cerere și întoarce arborele salvat. Cererea poartă versiunea
// de la care a pornit editorul (`base_version`): dacă între timp altcineva a
// salvat, răspunsul e 409 cu arborele actual, nu o suprascriere tăcută.
export async function PUT(req: NextRequest, { params }: RouteParams) {
  try {
    const { templateId } = await params
    const auth = await requireTemplateAccess(req, templateId, 'edit')
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Cerere invalidă' }, { status: 400 })
    }
    const baseVersion = (body as { base_version?: unknown }).base_version
    if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion)) {
      const message = 'Editorul a fost actualizat. Reîncarcă pagina ca să poți salva.'
      return NextResponse.json({ code: 'template_version_required', error: message, message }, { status: 428 })
    }

    const nameTaken = await templateNameRefusal(supabaseAdmin, (body as { name?: unknown }).name, templateId)
    if (nameTaken) return nameTaken

    const template = await saveTemplateTree(supabaseAdmin, templateId, body, {
      actorId: auth.profile.id,
      request: req,
      baseVersion,
      templateSelect: TEMPLATE_SELECT,
    })
    if (!template) return NextResponse.json({ error: 'Template negăsit' }, { status: 404 })
    return NextResponse.json({ template, tree_version: template.tree_version })
  } catch (error: any) {
    const conflict = userLifecycleConflict(error)
    if (conflict) return NextResponse.json(conflict.body, { status: conflict.status })
    const nameError = templateNameErrorResponse(error)
    if (nameError) return nameError
    if (error instanceof TemplateSaveError) return templateSaveErrorResponse(error)
    console.error('PUT /api/admin/templates/[templateId]/tree error:', error)
    return NextResponse.json({ error: error?.message ?? 'Nu am putut salva șablonul.' }, { status: 500 })
  }
}
