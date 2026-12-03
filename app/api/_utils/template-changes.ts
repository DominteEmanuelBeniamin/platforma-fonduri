import { createSupabaseServiceClient } from './supabase'
import type { TemplateStatus } from './auth'

/**
 * Conținutul șablonului s-a schimbat pe o rută per element (faze, activități,
 * documente): versiunea arborelui crește (#150, D5), ca un editor deschis pe
 * o versiune mai veche să primească conflict în loc să suprascrie.
 *
 * La un șablon publicat se pune și eticheta „modificări neaplicate în
 * proiecte”: seniorul poate modifica șabloane publicate, dar doar adminul
 * aplică modificările în proiecte; eticheta îi spune adminului că are ce
 * aplica. Salvarea întregului arbore face ambele în tranzacția ei
 * (`apply_template_save`).
 *
 * Nu aruncă niciodată: scrierea s-a făcut deja, iar o versiune ratată nu are
 * voie s-o transforme într-o eroare.
 */
export async function markTemplateChanged(template: { id: string; status: TemplateStatus }) {
  try {
    const admin = createSupabaseServiceClient()
    const { error: versionError } = await admin.rpc('bump_template_tree_version', { p_template_id: template.id })
    if (versionError) console.error('markTemplateChanged version failed:', { templateId: template.id, error: versionError })
    if (template.status !== 'published') return
    const { error } = await admin
      .from('project_templates')
      .update({ unpropagated_changes_at: new Date().toISOString() })
      .eq('id', template.id)
      .eq('status', 'published')
    if (error) console.error('markTemplateChanged failed:', { templateId: template.id, error })
  } catch (error) {
    console.error('markTemplateChanged failed:', { templateId: template.id, error })
  }
}

/** Golește eticheta după ce adminul a aplicat modificările în proiecte. */
export async function clearTemplateChanged(templateId: string) {
  try {
    const admin = createSupabaseServiceClient()
    const { error } = await admin
      .from('project_templates')
      .update({ unpropagated_changes_at: null })
      .eq('id', templateId)
    if (error) console.error('clearTemplateChanged failed:', { templateId, error })
  } catch (error) {
    console.error('clearTemplateChanged failed:', { templateId, error })
  }
}
