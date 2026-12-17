/**
 * Conflictul de versiune din editorul de șabloane (#150, D11).
 *
 * „Păstrează versiunea mea” retrimite arborele din editor peste versiunea
 * actuală. Dacă între timp celălalt utilizator a scos un element pe care
 * editorul încă îl are, rândul lui există în baza de date ca scos, deci
 * serverul ar refuza id-ul (`template_item_gone`) la nesfârșit. Elementele
 * acelea (și copiii lor) primesc aici id-uri noi: se recreează ca elemente
 * noi, cu tot conținutul din editor.
 *
 * Pur, fără importuri cu alias: testele îl încarcă direct.
 */

type Duplication = { source_id: string | null } & Record<string, unknown>

type NodeLike = { id: string; duplication?: Duplication; sourceLocalId?: string }
type DocLike = NodeLike
type ActivityLike = NodeLike & { document_requirements: readonly DocLike[] }
type PhaseLike = NodeLike & { activities: readonly ActivityLike[] }

type TreeLike = readonly {
  id: string
  activities?: readonly { id: string; document_requirements?: readonly { id: string }[] }[]
}[]

/** Toate id-urile unui arbore (faze, activități, cereri). */
export function treeIds(phases: TreeLike | null | undefined): Set<string> {
  const ids = new Set<string>()
  for (const phase of phases ?? []) {
    ids.add(phase.id)
    for (const activity of phase.activities ?? []) {
      ids.add(activity.id)
      for (const doc of activity.document_requirements ?? []) ids.add(doc.id)
    }
  }
  return ids
}

/**
 * @param serverIds id-urile din arborele actual de pe server
 * @param savedIds id-urile care existau pe server când a pornit editarea
 *   (ce era salvat): doar acelea pot fi „scoase între timp”; un element nou
 *   din editor își păstrează id-ul
 */
export function reidentifyRemovedItems<P extends PhaseLike>(
  phases: readonly P[],
  serverIds: ReadonlySet<string>,
  savedIds: ReadonlySet<string>,
  newId: () => string,
): P[] {
  const renamed = new Map<string, string>()
  const idFor = (id: string) => {
    if (!savedIds.has(id) || serverIds.has(id)) return id
    let next = renamed.get(id)
    if (!next) {
      next = newId()
      renamed.set(id, next)
    }
    return next
  }
  // Întâi id-urile, apoi trimiterile la ele (duplicările), ca o copie să
  // arate spre sursa recreată, nu spre rândul scos.
  for (const phase of phases) {
    idFor(phase.id)
    for (const activity of phase.activities) {
      idFor(activity.id)
      for (const doc of activity.document_requirements) idFor(doc.id)
    }
  }
  if (renamed.size === 0) return [...phases]

  const remap = <N extends NodeLike>(node: N): N => {
    const id = renamed.get(node.id) ?? node.id
    const sourceId = node.duplication?.source_id
    const duplication = sourceId && renamed.has(sourceId)
      ? { ...node.duplication!, source_id: renamed.get(sourceId)! }
      : node.duplication
    const sourceLocalId = node.sourceLocalId && renamed.has(node.sourceLocalId)
      ? renamed.get(node.sourceLocalId)
      : node.sourceLocalId
    if (id === node.id && duplication === node.duplication && sourceLocalId === node.sourceLocalId) return node
    return {
      ...node,
      id,
      ...(node.duplication ? { duplication } : {}),
      ...(node.sourceLocalId ? { sourceLocalId } : {}),
    }
  }
  return phases.map(phase => ({
    ...remap(phase),
    activities: phase.activities.map(activity => ({
      ...remap(activity),
      document_requirements: activity.document_requirements.map(remap),
    })),
  }))
}
