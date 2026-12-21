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

/** Labels or descriptions that DSH/Codex use for the "other, please specify" choice. */
export function isOtherOptionText(value: string | undefined): boolean {
    if (!value) return false;
    return /其他|其它|请说明|自定义|补充|other|custom|specify/i.test(value);
}

/** The option a person must explain when they pick it; inferred once and stored on the question. */
export function inferOtherOptionLabel(question: QuestionWithOptions): string | undefined {
    if (question.otherOptionLabel) return question.otherOptionLabel;
    return question.options?.find(option => isOtherOptionText(option.label) || isOtherOptionText(option.description))?.label;
}

export function selectedValues(value: string | string[] | undefined): string[] {
    if (Array.isArray(value)) return value.filter(item => typeof item === 'string' && item !== '');
    return typeof value === 'string' && value !== '' ? [value] : [];
}

/** The legacy value computed from a structured detail: the choice first, then the free text. */
export function legacyAnswerForDetail(detail: ProcessAnswerDetail): LegacyAnswerValue {
    const values = selectedValues(detail.value);
    const text = typeof detail.otherText === 'string' ? detail.otherText.trim() : '';
    if (!text) return Array.isArray(detail.value) ? detail.value : (values[0] ?? '');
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
        const value = values[question.question];
        if (value === undefined || value === '') continue;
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
    otherOptionLabel?: string,
): string {
    if (!value) return '';
    if (typeof value === 'object' && !Array.isArray(value)) {
        const selected = selectedValues(value.value);
        const text = typeof value.otherText === 'string' ? value.otherText.trim() : '';
        const choice = selected.join('、');
        if (!text) return choice;
        return otherOptionLabel && selected.includes(otherOptionLabel)
            ? `${choice} · 补充说明：${text}`
            : `${choice}${choice ? ' · ' : ''}${text}`;
    }
    const selected = selectedValues(value);
    const other = otherOptionLabel ? selected.indexOf(otherOptionLabel) : -1;
    if (other >= 0) {
        const choice = selected.slice(0, other + 1);
        const text = selected.slice(other + 1).join(' ').trim();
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
        const line = formatAnswerForDisplay(value, question.otherOptionLabel ?? inferOtherOptionLabel(question));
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
