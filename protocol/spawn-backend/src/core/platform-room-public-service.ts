import type { RoomKind, RoomRoleName } from "../room-contracts";
import type { PixelGridService } from "./pixel-grid-service";
import type { PlatformRoomSeedProjection } from "./platform-room-seed-contracts";

/** Public selection metadata only. The host validates provider support and
 * current readiness before producing this DTO; this type grants no execution,
 * payment, reference disclosure or model access. */
export type PublicMediaSelection =
  | {
      kind: "image";
      model: string;
      aspect_ratio: string;
      quality: "auto" | "low" | "medium" | "high" | "xhigh" | "max";
      resolution?: string;
    }
  | {
      kind: "video";
      model: string;
      duration: number;
      resolution: string;
      aspect_ratio: string;
      generate_audio: boolean;
    };
export interface PublicMediaRecipe {
  recipe_id: string;
  reference_mode?: "prompt" | "image" | "video";
  request: PublicMediaSelection;
  max_references: number;
  max_frame_images: number;
  reference_types?: ("image" | "video" | "audio")[];
  upper_bound_micro_usd: string | null;
  available: boolean;
  reason: string | null;
}
export interface PublicMediaRecommendations {
  image?: { recommended_model_id: string | null; alternative_model_ids: string[] };
  video?: { recommended_model_id: string | null; alternative_model_ids: string[] };
}
export interface PublicRegisteredPlatformRole {
  role: RoomRoleName;
  name: string;
  registration: "registered" | "unavailable";
  public_profile: "unpublished";
}
export type PlatformRoomPublicServiceBlocker =
  | "PUBLIC_CONTACT_APPROVAL_REQUIRED"
  | "COORDINATOR_ACTIVATION_REQUIRED"
  | "CUSTOMER_PAYMENT_ADAPTER_REQUIRED"
  | "REGISTERED_ROLE_UNAVAILABLE"
  | "ROOM_CAPABILITY_UNAVAILABLE"
  | "ROOM_SERVICE_OUTPUT_ADAPTER_UNAVAILABLE";
export interface PlatformRoomPublicServiceReadinessContext {
  readonly service_id: string;
  readonly kind: RoomKind;
  readonly required_capabilities: readonly string[];
}
export interface PlatformRoomPublicServiceReadiness {
  readonly launch_enabled: boolean;
  readonly native_bank_ready: boolean;
  readonly output_adapter_ready: boolean;
  readonly media_output_kinds?: readonly ("image" | "video")[];
  readonly media_recipes?: readonly PublicMediaRecipe[];
  readonly model_recommendations?: PublicMediaRecommendations;
  readonly blockers: readonly PlatformRoomPublicServiceBlocker[];
}
export interface PlatformRoomPublicServiceOptions {
  readonly pixelGridTextEnabled?: boolean;
  /** A synchronous read, without work, reservations or provider contact. */
  readonly readiness?: (
    service: Readonly<PlatformRoomPublicServiceReadinessContext>,
  ) => PlatformRoomPublicServiceReadiness;
}
export interface PlatformRoomPublicServiceView {
  schema_version: "spawn.platform-room-public-service.v1";
  service_id: string;
  /** Stable selection fingerprint; quotes and owner consent bind spending. */
  service_hash: string;
  purpose: string;
  native_text_services?: PixelGridService[];
  registered_roles: PublicRegisteredPlatformRole[];
  contact: { role: RoomRoleName; name: string } | null;
  readiness: { status: "ready" | "blocked"; scope: "new_commissions" };
  coordinator: { status: "activation_required" };
  activity: { status: "not_published"; observed_at: null; events: [] };
  commission: {
    status: "activation_required" | "quote_required";
    pricing_policy: "original_provider_cost_pass_through";
    quote_required: true;
    max_budget_required: true;
    media_output_kinds?: ("image" | "video")[];
    media_recipes?: PublicMediaRecipe[];
    model_recommendations?: PublicMediaRecommendations;
    blockers: PlatformRoomPublicServiceBlocker[];
  };
}
export interface PlatformRoomRegistrationProof {
  readonly room_id: string;
  readonly room_revision: number;
  readonly roles: readonly {
    readonly revision: number;
    readonly role_id: string;
    readonly agent_id: string;
    readonly agent_version: number;
  }[];
}
export interface PlatformRoomPublicServiceProjection extends PlatformRoomSeedProjection {
  public_service: PlatformRoomPublicServiceView;
}

/** The deployment supplies this read port using its original seed registry and
 * native pins. It returns only currently approved public projections and must
 * recheck registration after asynchronous reads. No server configuration is
 * embedded in the public package. */
export interface PlatformRoomPublicServicePort {
  list(
    approved: readonly PlatformRoomSeedProjection[],
    observeRegistration?: (proof: PlatformRoomRegistrationProof) => void,
  ): PlatformRoomPublicServiceProjection[];
}
