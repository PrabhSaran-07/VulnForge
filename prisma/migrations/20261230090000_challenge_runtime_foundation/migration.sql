CREATE TYPE "ChallengeRuntimeStatus" AS ENUM (
    'CREATED',
    'STARTING',
    'RUNNING',
    'STOPPING',
    'STOPPED',
    'EXPIRED',
    'FAILED',
    'DESTROYED'
);

CREATE TYPE "RuntimeOperationType" AS ENUM (
    'CREATE',
    'START',
    'STOP',
    'RESET',
    'DESTROY'
);

CREATE TYPE "RuntimeOperationStatus" AS ENUM (
    'PENDING',
    'COMPLETED',
    'FAILED',
    'UNKNOWN'
);

CREATE TABLE "challenge_runtime_instances" (
    "id" UUID NOT NULL,
    "creation_request_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "challenge_id" UUID NOT NULL,
    "attempt_id" UUID NOT NULL,
    "status" "ChallengeRuntimeStatus" NOT NULL DEFAULT 'CREATED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "stopped_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "runner_identifier" VARCHAR(100),
    "runner_resource_reference" VARCHAR(255),
    "failure_code" VARCHAR(100),
    "last_reconciled_at" TIMESTAMP(3),
    "last_cleanup_attempt_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "challenge_runtime_instances_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "challenge_runtime_instances_expiration_ordered" CHECK ("expires_at" > "created_at"),
    CONSTRAINT "challenge_runtime_instances_generation_nonnegative" CHECK ("generation" >= 0),
    CONSTRAINT "challenge_runtime_instances_runner_reference_pair" CHECK (
        ("runner_identifier" IS NULL AND "runner_resource_reference" IS NULL)
        OR ("runner_identifier" IS NOT NULL AND "runner_resource_reference" IS NOT NULL)
    ),
    CONSTRAINT "challenge_runtime_instances_attempt_id_user_id_challenge_i_fkey"
        FOREIGN KEY ("attempt_id", "user_id", "challenge_id")
        REFERENCES "challenge_attempts"("id", "user_id", "challenge_id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "runtime_operations" (
    "id" UUID NOT NULL,
    "instance_id" UUID NOT NULL,
    "operation" "RuntimeOperationType" NOT NULL,
    "status" "RuntimeOperationStatus" NOT NULL DEFAULT 'PENDING',
    "idempotency_key" UUID NOT NULL,
    "client_idempotency_key_hash" CHAR(64),
    "request_hash" CHAR(64) NOT NULL,
    "generation" INTEGER NOT NULL,
    "requester_user_id" UUID,
    "failure_code" VARCHAR(100),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "runtime_operations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "runtime_operations_generation_nonnegative" CHECK ("generation" >= 0),
    CONSTRAINT "runtime_operations_request_hash_format" CHECK ("request_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "runtime_operations_client_key_hash_format" CHECK (
        "client_idempotency_key_hash" IS NULL
        OR "client_idempotency_key_hash" ~ '^[0-9a-f]{64}$'
    ),
    CONSTRAINT "runtime_operations_completion_state" CHECK (
        ("status" IN ('PENDING', 'UNKNOWN') AND "completed_at" IS NULL)
        OR ("status" IN ('COMPLETED', 'FAILED') AND "completed_at" IS NOT NULL)
    ),
    CONSTRAINT "runtime_operations_failed_code_required" CHECK (
        "status" != 'FAILED' OR "failure_code" IS NOT NULL
    ),
    CONSTRAINT "runtime_operations_instance_fkey"
        FOREIGN KEY ("instance_id")
        REFERENCES "challenge_runtime_instances"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "runtime_operations_requester_user_fkey"
        FOREIGN KEY ("requester_user_id")
        REFERENCES "users"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "runtime_operation_attempts" (
    "id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "status" "RuntimeOperationStatus" NOT NULL DEFAULT 'PENDING',
    "failure_code" VARCHAR(100),
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "runtime_operation_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "runtime_operation_attempts_number_positive" CHECK ("attempt_number" > 0),
    CONSTRAINT "runtime_operation_attempts_completion_state" CHECK (
        ("status" IN ('PENDING', 'UNKNOWN') AND "finished_at" IS NULL)
        OR ("status" IN ('COMPLETED', 'FAILED') AND "finished_at" IS NOT NULL)
    ),
    CONSTRAINT "runtime_operation_attempts_failed_code_required" CHECK (
        "status" != 'FAILED' OR "failure_code" IS NOT NULL
    ),
    CONSTRAINT "runtime_operation_attempts_operation_fkey"
        FOREIGN KEY ("operation_id")
        REFERENCES "runtime_operations"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "challenge_runtime_instances_creation_request_id_key"
    ON "challenge_runtime_instances"("creation_request_id");
CREATE INDEX "challenge_runtime_instances_user_id_status_created_at_idx"
    ON "challenge_runtime_instances"("user_id", "status", "created_at");
CREATE INDEX "challenge_runtime_instances_attempt_id_status_idx"
    ON "challenge_runtime_instances"("attempt_id", "status");
CREATE INDEX "challenge_runtime_instances_status_expires_at_idx"
    ON "challenge_runtime_instances"("status", "expires_at");

CREATE UNIQUE INDEX "runtime_operations_idempotency_key_key"
    ON "runtime_operations"("idempotency_key");
CREATE UNIQUE INDEX "runtime_operations_requester_user_id_client_idempotency_key_key"
    ON "runtime_operations"("requester_user_id", "client_idempotency_key_hash");
CREATE INDEX "runtime_operations_instance_id_status_created_at_idx"
    ON "runtime_operations"("instance_id", "status", "created_at");
CREATE INDEX "runtime_operations_status_created_at_idx"
    ON "runtime_operations"("status", "created_at");

CREATE UNIQUE INDEX "runtime_operation_attempts_request_id_key"
    ON "runtime_operation_attempts"("request_id");
CREATE UNIQUE INDEX "runtime_operation_attempts_operation_id_attempt_number_key"
    ON "runtime_operation_attempts"("operation_id", "attempt_number");
CREATE INDEX "runtime_operation_attempts_status_started_at_idx"
    ON "runtime_operation_attempts"("status", "started_at");
