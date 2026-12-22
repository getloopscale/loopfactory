-- This migration used to move the job queue and the cron lock of the previous framework to the `loopzero_*`
-- tables. That rename was taken out: a new database needs nothing here, since LoopZero creates its own tables,
-- and a database that still holds the old tables has to be renamed by hand before the factory starts on it.
SELECT 1;
