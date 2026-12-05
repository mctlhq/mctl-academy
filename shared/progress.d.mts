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

export function latestPerQuestion<A extends { questionId: string; attemptedAt: string | Date }>(
  attempts: A[],
): A[];

export function calculateProgressStats(
  bundle: ReadonlyArray<{ id: string; domain: string }>,
  attempts: Array<{ questionId: string; correct: boolean; attemptedAt: string | Date }>,
  domainTitles?: Record<string, string>,
): OverallProgress;

export function recommendDomain(
  domainProgress: ReadonlyArray<DomainProgress>,
  weights: ReadonlyMap<string, number>,
): DomainProgress | null;
