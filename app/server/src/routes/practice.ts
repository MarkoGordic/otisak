import { Router, Request, Response } from 'express';
import { createPracticeInstance } from '../db/otisak';
import { canPractice, listPracticeTemplates } from '../lib/practiceAccess';
import { requireAuth } from '../middleware';

const router = Router();

router.use(requireAuth);

// GET /practice
router.get('/', async (req: Request, res: Response) => {
  try {
    const user = req.user!;
    const { subject_id } = req.query;

    const { exams, practiceDisabled } = await listPracticeTemplates(
      user,
      subject_id as string | undefined,
    );
    if (practiceDisabled) {
      return res.json({ exams, practice_disabled: true, public_only: true });
    }

    return res.json({ exams });
  } catch (error) {
    console.error('Get practice exams error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /practice/start
router.post('/start', async (req: Request, res: Response) => {
  try {
    const user = req.user!;
    const { exam_id } = req.body;

    if (!exam_id) {
      return res.status(400).json({ error: 'exam_id is required' });
    }

    // Only a template the caller is offered: a practice run hands out every
    // question with its answers, so any other exam id must not be copied.
    if (!(await canPractice(user, exam_id))) {
      return res.status(404).json({ error: 'Practice exam not found' });
    }

    const result = await createPracticeInstance(exam_id, user.id, {
      ip_address: req.ip || undefined,
      user_agent: req.headers['user-agent'] || undefined,
    });

    return res.json(result);
  } catch (error) {
    console.error('Start practice error:', error);
    return res.status(500).json({ error: (error as Error).message || 'Internal server error' });
  }
});

export default router;
