-- The configuration a pass ran under, sent to LoopTrace as `agent.version` (#1886). Passes recorded before it keep null.
ALTER TABLE "agent_run" ADD COLUMN "agent_version" text;
