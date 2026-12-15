import { describe, expect, it } from "vitest";
import {
  roomRoutingQuery,
  selectRoomRoutes,
} from "../../src/core/room-routing";
import type { PlatformRoomPublicServiceProjection } from "../../src/core/platform-room-public-service";
import { pixelGridResultContract } from "../../src/external-work/pixel-grid-contract";
import { hash } from "../../src/common";
const room = (id: string, kind = "research") =>
  ({
    room_id: `room_${id}`,
    name: id,
    kind,
    public_service: {
      service_id: id,
      service_hash: "sha256:" + "a".repeat(64),
      registered_roles: [
        {
          role: "researcher",
          name: "Researcher",
          registration: "registered",
          public_profile: "unpublished",
        },
      ],
      contact: { role: "researcher", name: "Researcher" },
      commission: { status: "quote_required", blockers: [] },
      private_context: "must not leak",
    },
  }) as unknown as PlatformRoomPublicServiceProjection;
const request = { required_capabilities: ["research.cited_findings"] };
describe("native public room routing", () => {
  it("selects eligible exact services without relying on historical activity", () => {
    const result = selectRoomRoutes(request, [
      room("ravel"),
      room("index"),
      room("latch", "coding"),
    ]);
    expect(result.candidates.map((c) => c.service_id)).toEqual([
      "index",
      "ravel",
    ]);
    expect(result.status).toBe("candidates_available");
    expect(JSON.stringify(result)).not.toContain("must not leak");
    expect(result.candidates.every((c) => c.quote_required)).toBe(true);
  });
  it("does not invent web, repository or live avatar capability", () => {
    for (const capability of [
      "research.web_search",
      "coding.repository_write",
      "avatar.live_session",
    ])
      expect(() =>
        selectRoomRoutes({ required_capabilities: [capability] }, [
          room("latch", "coding"),
        ]),
      ).toThrow();
  });
  it("fails closed for blocked, unpublished or missing roles", () => {
    const blocked = room("blocked"),
      noContact = room("no_contact"),
      missingRole = room("missing_role");
    blocked.public_service.commission.blockers.push(
      "ROOM_SERVICE_OUTPUT_ADAPTER_UNAVAILABLE",
    );
    noContact.public_service.contact = null;
    missingRole.public_service.registered_roles[0].registration = "unavailable";
    expect(
      selectRoomRoutes(request, [blocked, noContact, missingRole]).candidates,
    ).toEqual([]);
  });
  it("excludes ancestor rooms without rerouting to another capability", () => {
    expect(
      selectRoomRoutes({ ...request, exclude_room_ids: ["room_ravel"] }, [
        room("ravel"),
        room("latch", "coding"),
      ]).status,
    ).toBe("no_eligible_service");
  });
  it("preserves exact selection identity and changes hash when service changes", () => {
    const a = room("ravel");
    const before = selectRoomRoutes(request, [a]);
    a.public_service.service_hash = "sha256:" + "b".repeat(64);
    const after = selectRoomRoutes(request, [a]);
    expect(after.selection_hash).not.toBe(before.selection_hash);
    expect(after.candidates[0].service_hash).toBe(
      a.public_service.service_hash,
    );
  });
  it("rejects ambiguous duplicate service/room identities", () => {
    expect(() =>
      selectRoomRoutes(request, [room("ravel"), room("ravel")]),
    ).toThrow();
  });
  it("requires all requested outputs, not partial matching", () => {
    expect(
      selectRoomRoutes(
        {
          required_capabilities: [
            "research.cited_findings",
            "coding.diff_review",
          ],
        },
        [room("ravel"), room("latch", "coding")],
      ).candidates,
    ).toEqual([]);
  });
  it("does not infer working media from room kind alone", () => {
    expect(
      selectRoomRoutes({ required_capabilities: ["video.render"] }, [
        room("vesper", "video"),
      ]).candidates,
    ).toEqual([]);
  });
  it.each([
    ["art", "image", "art.image_generate"],
    ["video", "video", "video.render"],
  ] as const)(
    "requires an available matching %s recipe",
    (kind, output, capability) => {
      const target = room("media", kind);
      target.public_service.commission.media_output_kinds = [output];
      const recipe = {
        available: true,
        request: { kind: output },
      } as NonNullable<
        typeof target.public_service.commission.media_recipes
      >[number];
      target.public_service.commission.media_recipes = [recipe];
      const query = { required_capabilities: [capability] };
      expect(selectRoomRoutes(query, [target]).candidates).toHaveLength(1);
      recipe.available = false;
      expect(selectRoomRoutes(query, [target]).candidates).toHaveLength(0);
      recipe.available = true;
      recipe.request = {
        kind: output === "image" ? "video" : "image",
      } as typeof recipe.request;
      expect(selectRoomRoutes(query, [target]).candidates).toHaveLength(0);
    },
  );
  it("treats the same capabilities and exclusions in another order as the same request", () => {
    const media = room("media", "art");
    media.public_service.commission.media_output_kinds = ["image", "video"];
    media.public_service.commission.media_recipes = [
      { available: true, request: { kind: "image" } },
      { available: true, request: { kind: "video" } },
    ] as NonNullable<
      typeof media.public_service.commission.media_recipes
    >;
    const first = selectRoomRoutes(
      {
        required_capabilities: ["video.render", "art.image_generate"],
        exclude_room_ids: ["room_y", "room_x"],
      },
      [media],
    );
    const second = selectRoomRoutes(
      {
        required_capabilities: ["art.image_generate", "video.render"],
        exclude_room_ids: ["room_x", "room_y"],
      },
      [media],
    );
    expect(first.candidates).toHaveLength(1);
    expect(second).toEqual(first);
  });
  it("rejects unbounded, duplicate, unknown and empty query inputs", () => {
    for (const query of [
      "",
      "capability=research.web_search",
      "capability=research.cited_findings&capability=research.cited_findings",
      "capability=research.cited_findings&grant=allow",
    ])
      expect(() => roomRoutingQuery(new URLSearchParams(query))).toThrow();
  });
  it("reads only closed routing selectors", () => {
    expect(
      roomRoutingQuery(
        new URLSearchParams(
          "capability=coding.diff_review&exclude_room_id=room_latch",
        ),
      ),
    ).toEqual({
      required_capabilities: ["coding.diff_review"],
      exclude_room_ids: ["room_latch"],
    });
  });
  it("discovers a separately qualified pixel-grid text service without duplicating its Backroom",()=>{
    const index=room("index-09");
    const body={schema_version:"spawn.platform-pixel-grid-service.v1" as const,service_id:"index-09-pixel-grid-v1" as const,source_service_id:"index-09" as const,source_service_hash:index.public_service.service_hash,
      source_room_id:index.room_id,source_room_revision:1,source_agent_version:1,model_route_hash:hash("route"),production_instructions_hash:hash("instructions"),
      result_contract:"pixel_grid_v1" as const,result_contract_hash:hash(pixelGridResultContract),maximum_serialized_bytes:65536 as const,output_kind:"text" as const,requires_external_parent:true as const};
    const variant={...body,service_hash:hash(body),available:true,blockers:[]};
    index.public_service.native_text_services=[variant];
    const result=selectRoomRoutes({required_capabilities:["art.pixel_grid"]},[index,room("latch-03","coding")]);
    expect(result.candidates).toHaveLength(1);expect(result.candidates[0]).toMatchObject({room_id:index.room_id,service_id:variant.service_id,service_hash:variant.service_hash,capabilities:["art.pixel_grid"]});
    expect(selectRoomRoutes({required_capabilities:["research.cited_findings"]},[index]).candidates[0].service_id).toBe("index-09");
    variant.available=false;expect(selectRoomRoutes({required_capabilities:["art.pixel_grid"]},[index]).candidates).toEqual([]);
    variant.available=true;variant.service_hash=hash("forged");expect(()=>selectRoomRoutes({required_capabilities:["art.pixel_grid"]},[index])).toThrow();
  });
});
