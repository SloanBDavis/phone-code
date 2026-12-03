/**
 * What an ACP agent says about each of its models beyond the id and name: the
 * thinking levels and context window sizes it can run that model with. ACP has
 * no field for these, so they come from the model's `_meta` in `models.availableModels`.
 *
 * The keys are Grok Build's: `acp_model_meta` in the 1.x source (github.com/xai-org/grok-build,
 * agent/config.rs and xai-grok-sampling-types), still read by the 2.0.9 build's own client
 * (its `/model` and `/context-window` guide):
 *   supportsReasoningEffort  the model takes a reasoning effort
 *   reasoningEffort          its default effort
 *   reasoningEfforts         [{id, value, label, description, default}], the efforts it offers
 *   totalContextTokens       the context window it runs with by default
 *   contextWindows           the windows it can run with, listed only when there are several
 * A window is chosen with `session/set_model` for the same model and `_meta.contextWindow`
 * (tokens); the agent refuses one the model does not list.
 */
import type { EffortOption } from '@wandr/protocol';
import { arr, effortOptions, isRec, num, rec, str, type Rec } from '../shared/common.ts';

export interface ModelExtras {
  description?: string;
  efforts?: EffortOption[];
  defaultEffort?: string;
  contextSizes?: number[];
  defaultContextSize?: number;
}

/** Grok Build's levels for a model that takes an effort but lists none (its legacy_session_effort_options). */
const GROK_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'];

const sizes = (v: unknown): number[] =>
  [
    ...new Set(
      arr(v)
        .map((n) => num(n))
        .filter((n): n is number => n !== undefined && Number.isInteger(n) && n > 0),
    ),
  ].toSorted((a, b) => a - b);

/** One `availableModels` entry's extras; empty when its `_meta` says nothing of them. */
export function modelExtras(model: Rec): ModelExtras {
  const meta = isRec(model['_meta']) ? model['_meta'] : {};
  const out: ModelExtras = {};
  const description = str(model['description']);
  if (description) out.description = description;
  // Entries are objects in Grok Build; a bare id is taken too.
  const listed = arr(meta['reasoningEfforts']).map((o): Rec => (typeof o === 'string' ? { id: o } : rec(o)));
  if (listed.length > 0 || meta['supportsReasoningEffort'] === true) {
    const levels =
      listed.length > 0
        ? listed.map((o) => {
            const id = str(o['id']) ?? str(o['value']) ?? '';
            const about = str(o['description']);
            return { id, ...(about ? { description: about } : {}) };
          })
        : GROK_LEVELS.map((id) => ({ id }));
    // The agent's own label where it has one ("X-High"), else wandr's name for the id.
    const labels = new Map(listed.map((o) => [str(o['id']) ?? str(o['value']) ?? '', str(o['label'])]));
    const efforts = effortOptions(levels).map((e) => {
      const label = labels.get(e.id);
      return label ? Object.assign({}, e, { name: label }) : e;
    });
    if (efforts.length > 0) out.efforts = efforts;
    const marked = listed.find((o) => o['default'] === true);
    const fallback = str(meta['reasoningEffort']);
    const defaultEffort =
      (marked === undefined ? undefined : (str(marked['id']) ?? str(marked['value']))) ?? fallback;
    if (defaultEffort !== undefined && efforts.some((e) => e.id === defaultEffort))
      out.defaultEffort = defaultEffort;
  }
  const total = num(meta['totalContextTokens']);
  const listedSizes = arr(meta['contextWindows']);
  if (listedSizes.length > 1) {
    // The default window is accepted too, listed or not (grok-build ModelInfo::supports_context_window).
    const windows = sizes([...listedSizes, total]);
    const first = windows[0];
    if (windows.length > 1 && first !== undefined) {
      out.contextSizes = windows;
      out.defaultContextSize = total !== undefined && windows.includes(total) ? total : first;
    }
  }
  return out;
}
