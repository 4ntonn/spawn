import { z } from "zod";

export const publicBackroomId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,160}$(?![\s\S])/);

const utf8 = (max: number) =>
  z
    .string()
    .refine((value) => new TextEncoder().encode(value).byteLength <= max);
const publicName = z
  .string()
  .min(1)
  .refine((value) => Array.from(value).length <= 100);
const publicAgent = z
  .object({
    agent_id: publicBackroomId,
    name: publicName,
    backstory: utf8(8192),
  })
  .strict();
const publicTask = z
  .object({
    task_id: publicBackroomId,
    agent_id: publicBackroomId,
    title: publicName,
    output: utf8(65536),
  })
  .strict();

export const publicBackroomView = z
  .object({
    source: z.enum(["published_room", "platform_catalogue", "community_lobby"]),
    room: z
      .object({
        room_id: publicBackroomId,
        name: publicName,
        description: utf8(2048),
        agents: z.array(publicAgent).max(200),
        tasks: z.array(publicTask).max(200),
      })
      .strict(),
    has_more_publications: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    const { room } = value;
    if (
      new Set(room.agents.map((agent) => agent.agent_id)).size !==
      room.agents.length
    )
      context.addIssue({
        code: "custom",
        path: ["room", "agents"],
        message: "Duplicate agent IDs",
      });
    if (
      new Set(room.tasks.map((task) => task.task_id)).size !== room.tasks.length
    )
      context.addIssue({
        code: "custom",
        path: ["room", "tasks"],
        message: "Duplicate task IDs",
      });
    if (value.source === "community_lobby") {
      if (room.room_id !== "backrooms_main")
        context.addIssue({
          code: "custom",
          path: ["room", "room_id"],
          message: "Invalid community lobby",
        });
      if (room.agents.length + room.tasks.length > 200)
        context.addIssue({
          code: "custom",
          path: ["room"],
          message: "Too many publications",
        });
      if (
        value.has_more_publications &&
        room.agents.length + room.tasks.length !== 200
      )
        context.addIssue({
          code: "custom",
          path: ["has_more_publications"],
          message: "More publications require a full page",
        });
    } else {
      if (!/^room_[A-Za-z0-9_-]{1,155}$(?![\s\S])/.test(room.room_id))
        context.addIssue({
          code: "custom",
          path: ["room", "room_id"],
          message: "Invalid published room ID",
        });
      if (
        room.agents.length ||
        room.tasks.length ||
        value.has_more_publications
      )
        context.addIssue({
          code: "custom",
          path: ["room"],
          message: "Room metadata cannot include community publications",
        });
    }
  });

export type PublicBackroomView = z.infer<typeof publicBackroomView>;
