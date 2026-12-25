type RestPersonQuality = {
  employeeId: string;
  totalPairs: number;
  imposedPairs: number;
  adjustablePairs: number;
  correctableExcess: number;
  weeklyRepetitions: number;
};
export type RestPairSummary = {
  targetMonthlyPairs: 2;
  totalPairs: number;
  imposedPairs: number;
  adjustablePairs: number;
  correctableExcess: number;
  peopleAboveTarget: number;
  concentration: number;
  weeklyRepetitions: number;
  people: RestPersonQuality[];
};
