-- Slice 5: on-device / server Gemma pre-screen of the onboarding cooler photo.
-- Advisory only: an admin still approves the cooler in the review queue.
alter table ai_decision_logs drop constraint if exists ai_decision_logs_feature_check;
alter table ai_decision_logs add constraint ai_decision_logs_feature_check
  check (feature in ('pickup_inspection', 'voice_command', 'optimize_dispatch', 'farm_insights', 'review_evidence', 'equipment_inspection'));
