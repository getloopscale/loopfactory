-- Each judge has its own LoopTrace evaluator (#1706). A calibration request records the evaluator it was for, and one
-- asked of the evaluator every judge of a scorer shared before keeps null, so no judge is trusted by it.
ALTER TABLE "scorer_looptrace_calibration" ADD COLUMN "evaluator_name" text;
