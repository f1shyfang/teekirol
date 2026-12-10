-- Additive reason codes required by the shared guard contract.
-- `ALTER TYPE ... ADD VALUE` is inherited by existing array columns, so no table rewrite
-- is needed and the earlier guard migration stays untouched.
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'invalid_request_shape' AFTER 'unsupported_encoding';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'empty_text' AFTER 'invalid_request_shape';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'detector_saturated' AFTER 'empty_text';
