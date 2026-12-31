-- The LoopTrace each calibration request went to (#1884): a request to one never holds back nor decides for another.
ALTER TABLE "scorer_looptrace_calibration" ADD COLUMN "destination" text;