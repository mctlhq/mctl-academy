export interface DomainProgress {
  domainId: string;
  domainTitle: string;
  totalQuestions: number;
  attemptedQuestions: number;
  correctQuestions: number;
  accuracy: number;
  solvedPercent: number;
  unseenQuestions: number;
}

export interface OverallProgress {
  totalBankQuestions: number;
  totalAttempted: number;
  totalCorrect: number;
  overallAccuracy: number;
  totalMistakes: number;
  totalUnseen: number;
  solvedPercent: number;
  domainProgress: DomainProgress[];
}

export function latestPerQuestion<A extends { questionId: string; attemptedAt: string }>(attempts: A[]): A[];

export function calculateProgressStats(
  bundle: Array<{ id: string; domain: string }>,
  attempts: Array<{ questionId: string; correct: boolean; attemptedAt: string }>,
  domainTitles?: Record<string, string>,
): OverallProgress;
