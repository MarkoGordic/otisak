import { createHash } from 'crypto';
import type { OtisakExamResults, OtisakQuestionWithAnswers } from '../db/otisak-types';

// Questions in the shape another app renders them. Nothing that gives the answer
// away is in a running question: `content` of an ordering, matching or
// fill-blank question IS the answer key, so it is taken apart here.

type Content = {
  items?: string[];
  left?: string[];
  right?: string[];
  blanks?: Array<{ id: string; correct?: string }>;
  snippet?: string;
  language?: string;
};

function parseContent(raw: string | null): Content {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Stable per question, so a reload shows the same order.
function scrambled(list: string[], seed: string): string[] {
  const key = (s: string, i: number) =>
    createHash('sha256').update(`${seed}:${i}:${s}`).digest('hex');
  return list
    .map((value, i) => ({ value, k: key(value, i) }))
    .sort((a, b) => (a.k < b.k ? -1 : 1))
    .map((x) => x.value);
}

// An order to fix must not arrive already fixed: an untouched question counts as
// unanswered, so the student who agreed with it would get nothing.
function toOrder(items: string[], seed: string): string[] {
  const mixed = scrambled(items, seed);
  const same = mixed.every((item, i) => item === items[i]);
  return same ? [...mixed.slice(1), ...mixed.slice(0, 1)] : mixed;
}

export function studentQuestion(q: OtisakQuestionWithAnswers) {
  const c = parseContent(q.content);
  return {
    id: q.id,
    type: q.type,
    text: q.text,
    points: Number(q.points),
    multi: q.multi_answer,
    image: q.type === 'image' ? q.content : null,
    code:
      q.type === 'code' && q.content
        ? { snippet: c.snippet ?? q.content, language: c.language ?? null }
        : null,
    answers: q.answers.map((a) => ({ id: a.id, text: a.text })),
    items: q.type === 'ordering' ? toOrder(c.items ?? [], q.id) : [],
    left: q.type === 'matching' ? (c.left ?? []) : [],
    right: q.type === 'matching' ? scrambled(c.right ?? [], q.id) : [],
    blanks: q.type === 'fill_blank' ? (c.blanks ?? []).map((b) => b.id) : [],
  };
}

export function studentResult(r: OtisakExamResults['questions'][number]) {
  const c = parseContent(r.question.content);
  return {
    ...studentQuestion({ ...r.question, answers: r.answers }),
    selected: r.selected_answer_ids,
    correct: r.correct_answer_ids,
    text_answer: r.text_answer,
    awarded: r.points_awarded,
    grading: r.ai_grading_status,
    feedback: r.ai_feedback,
    explanation: r.question.explanation ?? null,
    solution: {
      items: c.items ?? [],
      pairs: (c.left ?? []).map((l, i) => [l, c.right?.[i] ?? '']),
      blanks: (c.blanks ?? []).map((b) => [b.id, b.correct ?? '']),
    },
  };
}
