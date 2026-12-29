-- What the factory queued to which LoopTrace (#1748): a move to another destination sends the last 30 days again,
-- and a second resend to the same destination sends nothing twice.
CREATE TABLE "trace_sent" (
	"destination" text NOT NULL,
	"key" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trace_sent_destination_key_pk" PRIMARY KEY("destination","key")
);
