/**
 * Pure projections for structured question answers. No node imports: the workbench page bundles this
 * module directly, so the browser and the gateway share one definition of the "other" text contract.
 *
 * Legacy answers are `string | string[]`. Structured answers add `{ value, otherText? }` while the
 * gateway still derives the legacy value from it, so DSH's existing `selected + custom` mapping keeps
 * working byte for byte.
 */
export interface ProcessAnswerDetail {
    value: string | string[];
    otherText?: string;
}
export type LegacyAnswerValue = string | string[];
export type LegacyAnswerMap = Record<string, LegacyAnswerValue>;
export type AnswerDetailMap = Record<string, ProcessAnswerDetail>;

export interface QuestionWithOptions {
    question: string;
    options?: { label: string; description?: string }[];
    otherOptionLabel?: string;
    multiSelect?: boolean;
}

/** What a display needs to tell a real option apart from free text. */
export interface AnswerDisplayContext {
    /** The option that asks for free text, when the caller knows it. */
    otherOptionLabel?: string;
    /** Every option the question offered, so legacy arrays can be split into choices and text. */
    options?: readonly { label: string }[];
}

/**
 * The canonical "other, please specify" labels. The match is whole-label: a label only counts when it
 * IS one of these (or carries one in a parenthetical), never when it merely contains the word. That
 * keeps `Customer data` and `Use another branch` out of the "other" bucket.
 */
const OTHER_LABEL_EXACT = /^(其他|其它|其他选项|其它选项|请说明|请补充(说明|内容|文字)?|请填写|自定义|自定义项|补充说明|说明|other|others|custom|customize|specify|something else|none of the above|other option|other choice)$/i;
/** An explicit "tell us more" phrase. Only meaningful inside a hint, never as a bare substring. */
const OTHER_PHRASE = /(请说明|请补充说明|请填写|please\s+specify|specify\s+below|fill\s+in\s+below)/i;
/** A description only proves "other" when it is short: a long sentence may still be a normal option. */
const OTHER_DESCRIPTION_MAX_CHARS = 24;

/** The parenthetical hint at the end of a label, e.g. `C（其他/请说明）` → `其他/请说明`. */
function parentheticalHint(value: string): string | undefined {
    const match = /[（(]([^（()）]*)[）)]\s*$/.exec(value);
    return match ? match[1] : undefined;
}

/** Drop a leading option letter (`C`, `C.`, `3)`) and the brackets around a hint. */
function normalizeHint(value: string): string {
    return value
        .replace(/^[A-Za-z]\s*[.、:：)）]\s*/, '')
        .replace(/^[A-Za-z]\s+(?=\S)/, '')
        .replace(/^[（(]\s*/, '')
        .replace(/\s*[）)]$/, '')
        .trim();
}

/** True when the label itself IS the "other, please specify" choice. */
export function isOtherOptionText(value: string | undefined): boolean {
    if (!value) return false;
    const text = value.trim();
    if (!text) return false;
    const hint = parentheticalHint(text);
    if (hint !== undefined) {
        const inner = normalizeHint(hint);
        if (OTHER_LABEL_EXACT.test(inner) || OTHER_PHRASE.test(inner)) return true;
        const head = normalizeHint(text.slice(0, text.length - hint.length - 2));
        return OTHER_LABEL_EXACT.test(head);
    }
    return OTHER_LABEL_EXACT.test(normalizeHint(text));
}

/** True when a description is an explicit "other" hint (short, and it asks for the details). */
export function isOtherOptionDescription(value: string | undefined): boolean {
    if (!value) return false;
    const text = value.trim();
    if (!text) return false;
    const hint = parentheticalHint(text);
    if (hint !== undefined) return OTHER_LABEL_EXACT.test(normalizeHint(hint)) || OTHER_PHRASE.test(hint);
    return text.length <= OTHER_DESCRIPTION_MAX_CHARS && OTHER_PHRASE.test(text);
}

/**
 * The option a person must explain when they pick it. An explicit `otherOptionLabel` always wins; then a
 * real "other" LABEL wins over any description hint, so a later true "其他" option is never shadowed by
 * an earlier ordinary option that merely mentions the word.
 */
export function inferOtherOptionLabel(question: QuestionWithOptions): string | undefined {
    if (question.otherOptionLabel) return question.otherOptionLabel;
    const options = question.options ?? [];
    const byLabel = options.find(option => isOtherOptionText(option.label));
    if (byLabel) return byLabel.label;
    return options.find(option => isOtherOptionDescription(option.description))?.label;
}

/** The chosen values of an answer; blank-only entries never count as an answer. */
export function selectedValues(value: string | string[] | undefined): string[] {
    if (Array.isArray(value)) {
        return value.filter(item => typeof item === 'string').map(item => item.trim()).filter(item => item !== '');
    }
    return typeof value === 'string' && value.trim() !== '' ? [value.trim()] : [];
}

/** The legacy value computed from a structured detail: the choice first, then the free text. */
export function legacyAnswerForDetail(detail: ProcessAnswerDetail): LegacyAnswerValue {
    const values = selectedValues(detail.value);
    const text = typeof detail.otherText === 'string' ? detail.otherText.trim() : '';
    if (!text) return Array.isArray(detail.value) ? values : (values[0] ?? '');
    return [...values, text];
}

/** Whether the page may submit this question: a choice is present and an "other" choice has text. */
export function isQuestionAnswered(
    question: QuestionWithOptions,
    value: string | string[] | undefined,
    otherText: string | undefined,
): boolean {
    const values = selectedValues(value);
    if (!values.length) return false;
    const other = inferOtherOptionLabel(question);
    if (other && values.includes(other)) return Boolean(otherText && otherText.trim());
    return true;
}

/** Build the legacy answers map and the structured details map from one page submission. */
export function buildAnswerPayload(
    questions: readonly QuestionWithOptions[],
    values: Record<string, string | string[] | undefined>,
    otherTexts: Record<string, string | undefined>,
): { answers: LegacyAnswerMap; answerDetails: AnswerDetailMap } {
    const answers: LegacyAnswerMap = {};
    const answerDetails: AnswerDetailMap = {};
    for (const question of questions) {
        const raw = values[question.question];
        if (raw === undefined) continue;
        const value = Array.isArray(raw) ? raw.map(item => item.trim()).filter(item => item !== '') : raw.trim();
        if (value === '' || (Array.isArray(value) && !value.length)) continue;
        const text = otherTexts[question.question]?.trim() ?? '';
        const detail: ProcessAnswerDetail = text ? { value, otherText: text } : { value };
        answerDetails[question.question] = detail;
        answers[question.question] = legacyAnswerForDetail(detail);
    }
    return { answers, answerDetails };
}

/** Human-readable answer for an answered card: choice(s) plus an explicit "补充说明" when present. */
export function formatAnswerForDisplay(
    value: ProcessAnswerDetail | LegacyAnswerValue | undefined,
    context?: AnswerDisplayContext,
): string {
    if (!value) return '';
    if (typeof value === 'object' && !Array.isArray(value)) {
        const selected = selectedValues(value.value);
        const text = typeof value.otherText === 'string' ? value.otherText.trim() : '';
        const choice = selected.join('、');
        if (!text) return choice;
        return context?.otherOptionLabel && selected.includes(context.otherOptionLabel)
            ? `${choice} · 补充说明：${text}`
            : `${choice}${choice ? ' · ' : ''}${text}`;
    }
    const selected = selectedValues(value);
    if (!selected.length) return '';
    const known = new Set((context?.options ?? []).map(option => option.label.trim()));
    if (known.size) {
        // Legacy multi-select answers carry the free text as one more entry; the offered options tell
        // the choices from that text, so a real option is never swallowed by the explanation.
        const choices = selected.filter(item => known.has(item));
        const text = selected.filter(item => !known.has(item)).join(' ').trim();
        if (!choices.length) return text ? `补充说明：${text}` : '';
        return text ? `${choices.join('、')} · 补充说明：${text}` : choices.join('、');
    }
    const other = context?.otherOptionLabel;
    const otherIndex = other ? selected.indexOf(other) : -1;
    if (otherIndex >= 0) {
        const choice = selected.slice(0, otherIndex + 1);
        const text = selected.slice(otherIndex + 1).join(' ').trim();
        return text ? `${choice.join('、')} · 补充说明：${text}` : selected.join('、');
    }
    return selected.join('、');
}

/** Short read-only preview for resolved-event notifications; never echoes prompts or tool output. */
export function answerPreviewFromAnswer(
    answers: LegacyAnswerMap | undefined,
    details: AnswerDetailMap | undefined,
    questions: readonly QuestionWithOptions[] = [],
    limit = 240,
): string {
    const parts: string[] = [];
    for (const question of questions) {
        const detail = details?.[question.question];
        const value = detail ?? answers?.[question.question];
        const line = formatAnswerForDisplay(value, {
            otherOptionLabel: inferOtherOptionLabel(question),
            options: question.options ?? [],
        });
        if (line) parts.push(questions.length > 1 ? `${question.question}：${line}` : line);
    }
    if (!parts.length) {
        for (const [key, value] of Object.entries(details ?? {})) {
            const line = formatAnswerForDisplay(value);
            if (line) parts.push(questions.length > 1 ? `${key}：${line}` : line);
        }
    }
    if (!parts.length) {
        for (const [key, value] of Object.entries(answers ?? {})) {
            const line = formatAnswerForDisplay(value);
            if (line) parts.push(questions.length > 1 ? `${key}：${line}` : line);
        }
    }
    const text = parts.join('；').replace(/[\r\n\t]+/g, ' ').trim();
    return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}
