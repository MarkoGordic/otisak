import { getSelfServicePracticeExams } from '../db/otisak';
import { getAssignedSubjectIds } from '../db/auth-helpers';
import { getSetting } from '../db/settings';
import type { OtisakExamWithSubject } from '../db/otisak-types';

// Which practice templates a person is offered. The one answer for both listing
// them and starting one.
export async function listPracticeTemplates(
  user: { id: string; role: string },
  subjectId?: string,
): Promise<{ exams: OtisakExamWithSubject[]; practiceDisabled: boolean }> {
  // Staff practice like students, but with wider template visibility:
  // admins see every self-service template, assistants additionally see
  // the ones on their assigned subjects.
  let staffScope: { allSubjects?: boolean; subjectIds?: string[] } | undefined;
  if (user.role === 'admin') {
    staffScope = { allSubjects: true };
  } else if (user.role === 'assistant' || user.role === 'professor') {
    staffScope = { subjectIds: await getAssignedSubjectIds(user.id) };
  }
  const exams = await getSelfServicePracticeExams(user.id, subjectId, staffScope);

  // When practice mode is globally disabled we still expose public practice
  // exams (the built-in demo, anything an admin chose to leave public) so the
  // dashboard never goes completely empty.
  if (user.role === 'student' && (await getSetting('practice_mode_enabled')) === 'false') {
    return { exams: exams.filter((e) => e.is_public), practiceDisabled: true };
  }
  return { exams, practiceDisabled: false };
}

export async function canPractice(
  user: { id: string; role: string },
  examId: string,
): Promise<boolean> {
  const { exams } = await listPracticeTemplates(user);
  return exams.some((e) => e.id === examId);
}
