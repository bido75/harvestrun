// Tags offered with each 1-5 star rating. Fixed lists keep reviews comparable and free of personal data.
export type RatingTarget = 'farm' | 'worker' | 'customer';

export const RATING_TAGS = {
  farm: ['fresh', 'well_packed', 'accurate_weight', 'ready_on_time', 'friendly', 'late_prep', 'missing_items', 'poor_packaging'],
  worker: ['on_time', 'careful_handling', 'cold_chain_kept', 'friendly', 'great_communication', 'late', 'damaged_items', 'wrong_address'],
  customer: ['easy_dropoff', 'clear_instructions', 'friendly', 'hard_to_find', 'unresponsive', 'unsafe_dropoff'],
} as const satisfies Record<RatingTarget, readonly string[]>;

export const tagLabel = (t: string) => t.replace(/_/g, ' ');
