import { Router, Request, Response, NextFunction } from 'express';
import {
  autoFinishIfExpired,
  createPracticeInstance,
  finishAttempt,
  getActiveAttempt,
  getAttemptResults,
  getOtisakExamById,
  getOtisakQuestions,
  getSavedAnswers,
  shuffleArray,
  submitAttemptAnswers,
} from '../db/otisak';
import { query } from '../db/client';
import { findOrCreateElpisUser, findUserByElpisId, findUserIdByElpisId } from '../db/users';
import type { User } from '../db/types';
import type { OtisakAttempt, OtisakExam, SubmitAttemptAnswerInput } from '../db/otisak-types';
import { getImage } from '../lib/images';
import { listPracticeTemplates } from '../lib/practiceAccess';
import { requireServiceToken, studentClients } from '../lib/requireServiceToken';
import { studentQuestion, studentResult } from '../lib/studentQuestion';

// ---------------------------------------------------------------------------
// Practice, run from inside another app (StudyNest). The caller is trusted to
// have signed the student in and names them by ELPIS ID `sub`.
//
// Practice only. Every route below works on a private practice run the named
// student owns; real exams, with their lockdown, requests and room control,
// stay in otisak itself.
// ---------------------------------------------------------------------------

const router = Router();
router.use(requireServiceToken(studentClients));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Matches nobody: what a person with no otisak account yet may see.
const NOBODY = { id: '00000000-0000-0000-0000-000000000000', role: 'student' };
// The last answers leave the browser when its clock reaches zero.
const SUBMIT_GRACE_S = 10;
const MAX_ANSWER_LENGTH = 20_000;

type Handler = (req: Request, res: Response) => Promise<unknown>;
const route = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};

async function studentBySub(sub: string): Promise<User | null | 'inactive'> {
  const user = await findUserByElpisId(sub);
  if (user) return user;
  return (await findUserIdByElpisId(sub)) ? 'inactive' : null;
}

// What this person may start. The list and the start route must agree.
async function offeredTests(user: User | null, subjectId?: string) {
  const { exams } = await listPracticeTemplates(user ?? NOBODY, subjectId);
  return (
    exams
      .map((e) => ({
        id: e.id,
        title: e.title,
        description: e.description,
        subject: e.subject_id ? { id: e.subject_id, name: e.subject_name } : null,
        duration_minutes: e.duration_minutes,
        question_count: e.uses_question_bank
          ? e.bank_question_count || e.question_count
          : e.question_count,
      }))
      // A bank template with no draw rules yet would start an empty test.
      .filter((test) => test.question_count > 0)
  );
}

function secondsLeft(exam: OtisakExam, attempt: OtisakAttempt): number {
  const total = exam.duration_minutes * 60 + Number(exam.extra_seconds ?? 0);
  return Math.round(total - (Date.now() - new Date(attempt.started_at).getTime()) / 1000);
}

type Run = { user: User; exam: OtisakExam; attempt: OtisakAttempt };

// The student's own practice run, or null for anything else.
async function findRun(sub: string, runId: string): Promise<Run | null> {
  if (!UUID.test(runId)) return null;
  const user = await studentBySub(sub);
  if (!user || user === 'inactive') return null;
  const exam = await getOtisakExamById(runId);
  if (!exam || exam.exam_mode !== 'practice' || !exam.parent_exam_id) return null;
  const { rows } = await query<OtisakAttempt>(
    `SELECT * FROM otisak_attempts WHERE exam_id = $1 AND user_id = $2
     ORDER BY started_at DESC LIMIT 1`,
    [runId, user.id],
  );
  return rows[0] ? { user, exam, attempt: rows[0] } : null;
}

async function runPayload({ exam, attempt: found }: Run) {
  const attempt = (await autoFinishIfExpired(found)) ?? found;
  const head = {
    id: exam.id,
    test_id: exam.parent_exam_id,
    subject_id: exam.subject_id,
    title: exam.title,
    started_at: attempt.started_at,
    submitted: attempt.submitted,
  };

  if (attempt.submitted) {
    const results = await getAttemptResults(attempt.id);
    return {
      ...head,
      result: {
        points: Number(attempt.total_points),
        max: Number(attempt.max_points),
        time_spent_seconds: attempt.time_spent_seconds,
        pass_threshold: exam.has_pass_threshold ? Number(exam.pass_threshold) : null,
        questions: (results?.questions ?? []).map(studentResult),
      },
    };
  }

  // The same seeded order getAttemptResults reproduces afterwards.
  const seed = Number(attempt.shuffle_seed) | 0;
  let questions = await getOtisakQuestions(exam.id);
  if (exam.shuffle_questions) questions = shuffleArray(questions, seed);
  if (exam.shuffle_answers) {
    questions = questions.map((q, i) => ({ ...q, answers: shuffleArray(q.answers, seed + i + 1) }));
  }
  return {
    ...head,
    seconds_left: Math.max(0, secondsLeft(exam, attempt)),
    negative_points: exam.negative_points_enabled ? Number(exam.negative_points_value) : 0,
    questions: questions.map(studentQuestion),
    saved: (await getSavedAnswers(attempt.id)).map((s) => ({
      question_id: s.question_id,
      selected: s.selected_answer_ids,
      text_answer: s.text_answer,
    })),
  };
}

// GET /images/:id - a question's picture.
router.get(
  '/images/:id',
  route(async (req, res) => {
    const img = UUID.test(req.params.id) ? await getImage(req.params.id) : null;
    if (!img) return res.status(404).json({ error: 'Not found' });
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.type(img.mime);
    return res.send(img.data);
  }),
);

// GET /:sub/practice[?subject_id=] - tests on offer, and the student's latest runs.
router.get(
  '/:sub/practice',
  route(async (req, res) => {
    const subjectId = typeof req.query.subject_id === 'string' ? req.query.subject_id : undefined;
    if (subjectId && !UUID.test(subjectId)) return res.json({ tests: [], runs: [] });

    const user = await studentBySub(req.params.sub);
    if (user === 'inactive') return res.status(403).json({ error: 'Account is deactivated' });

    const tests = await offeredTests(user, subjectId);
    if (!user) return res.json({ tests, runs: [] });

    // Finished runs, plus one still inside its time. Abandoned ones are noise.
    const { rows } = await query<{
      id: string;
      test_id: string;
      title: string;
      subject_id: string | null;
      subject_name: string | null;
      started_at: Date;
      submitted: boolean;
      points: string;
      max: string;
    }>(
      `SELECT e.id, e.parent_exam_id AS test_id, e.title, e.subject_id, s.name AS subject_name,
              a.started_at, a.submitted, a.total_points AS points, a.max_points AS max
       FROM otisak_attempts a
       JOIN otisak_exams e ON e.id = a.exam_id
       LEFT JOIN otisak_subjects s ON s.id = e.subject_id
       WHERE a.user_id = $1 AND e.exam_mode = 'practice' AND e.parent_exam_id IS NOT NULL
         AND ($2::uuid IS NULL OR e.subject_id = $2)
         AND (a.submitted OR a.started_at
              + make_interval(secs => e.duration_minutes * 60 + e.extra_seconds) > NOW())
       ORDER BY a.started_at DESC
       LIMIT 20`,
      [user.id, subjectId ?? null],
    );
    return res.json({
      tests,
      runs: rows.map((r) => ({ ...r, points: Number(r.points), max: Number(r.max) })),
    });
  }),
);

// POST /:sub/practice/:testId/start {name} - start a run, or return the one
// already going. The otisak account is made here, on the first start.
router.post(
  '/:sub/practice/:testId/start',
  route(async (req, res) => {
    const { sub, testId } = req.params;
    let user = await studentBySub(sub);
    if (user === 'inactive') return res.status(403).json({ error: 'Account is deactivated' });

    if (!(await offeredTests(user)).some((test) => test.id === testId)) {
      return res.status(404).json({ error: 'Practice test not found' });
    }

    // No email on purpose: matching one would attach this sub to an existing
    // account on the calling app's word. That stays with otisak's own sign-in.
    user ??= await findOrCreateElpisUser({
      sub,
      email: null,
      emailVerified: false,
      name: typeof req.body?.name === 'string' ? req.body.name.slice(0, 200) : null,
    });
    if (!user) return res.status(403).json({ error: 'Account is not available' });

    const going = await query<{ id: string }>(
      `SELECT e.id FROM otisak_attempts a JOIN otisak_exams e ON e.id = a.exam_id
       WHERE a.user_id = $1 AND e.parent_exam_id = $2 AND NOT a.submitted
         AND a.started_at + make_interval(secs => e.duration_minutes * 60 + e.extra_seconds) > NOW()
       ORDER BY a.started_at DESC LIMIT 1`,
      [user.id, testId],
    );
    if (going.rows[0]) return res.json({ run_id: going.rows[0].id, resumed: true });

    const { exam } = await createPracticeInstance(testId, user.id);
    return res.status(201).json({ run_id: exam.id, resumed: false });
  }),
);

// GET /:sub/runs/:runId - the running test, or its review once submitted.
router.get(
  '/:sub/runs/:runId',
  route(async (req, res) => {
    const run = await findRun(req.params.sub, req.params.runId);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    return res.json(await runPayload(run));
  }),
);

function parseAnswers(raw: unknown): SubmitAttemptAnswerInput[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 500).flatMap((a): SubmitAttemptAnswerInput[] => {
    if (!a || typeof a !== 'object') return [];
    const { question_id, selected, text_answer } = a as Record<string, unknown>;
    if (typeof question_id !== 'string' || !UUID.test(question_id)) return [];
    if (typeof text_answer === 'string') {
      const text = text_answer.slice(0, MAX_ANSWER_LENGTH);
      return [{ question_id, selected_answer_id: null, text_answer: text }];
    }
    const ids = Array.isArray(selected)
      ? selected.filter((s): s is string => typeof s === 'string' && UUID.test(s))
      : [];
    return [{ question_id, selected_answer_id: null, selected_answer_ids: ids.slice(0, 50) }];
  });
}

// POST /:sub/runs/:runId/answers {answers, submit} - save, and optionally hand in.
router.post(
  '/:sub/runs/:runId/answers',
  route(async (req, res) => {
    const run = await findRun(req.params.sub, req.params.runId);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    const attempt = await getActiveAttempt(run.exam.id, run.user.id);
    if (!attempt) return res.json({ submitted: true });

    const left = secondsLeft(run.exam, attempt);
    if (left >= -SUBMIT_GRACE_S) {
      await submitAttemptAnswers(attempt.id, parseAnswers(req.body?.answers));
    }
    if (req.body?.submit !== true && left > 0) {
      return res.json({ submitted: false, seconds_left: left });
    }
    const limit = run.exam.duration_minutes * 60 + Number(run.exam.extra_seconds ?? 0);
    await finishAttempt(attempt.id, Math.min(limit, limit - left));
    return res.json({ submitted: true });
  }),
);

export default router;
