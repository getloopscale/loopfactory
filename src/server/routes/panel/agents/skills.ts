import { route } from 'loopzero/server/define'
import { z } from 'zod'
import { SKILL_ROLES } from '../../../../shared/panel'
import { getDb } from '../../../db'
import { githubAppFromEnv } from '../../../factory/deps'
import { safePath } from '../../../factory/skill-source'
import { skillReader } from '../../../github/skill-source'
import { ownerOnly } from '../../../panel/policy'
import { saveChoice, saveSource, skillsView } from '../../../panel/skills'

const repository = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/)
  .refine(safePath)
export const GET = route()
  .policy(ownerOnly)
  .query(z.object({ repository: repository.optional() }))
  .handler(({ query }) =>
    skillsView(getDb(), skillReader(githubAppFromEnv()), query.repository ?? null),
  )
  .build()
export const PUT = route()
  .policy(ownerOnly)
  .body(
    z.object({
      repository,
      ref: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine((ref) => ref !== '.' && ref !== '..'),
      path: z
        .string()
        .trim()
        .refine((path) => !path || safePath(path)),
      allowHooks: z.boolean(),
    }),
  )
  .handler(async ({ body }) => {
    try {
      return await saveSource(getDb(), skillReader(githubAppFromEnv()), body)
    } catch (error) {
      return Response.json(
        {
          error: 'refused',
          message: error instanceof Error ? error.message : 'Invalid skill source',
        },
        { status: 409 },
      )
    }
  })
  .build()
export const POST = route()
  .policy(ownerOnly)
  .body(
    z.object({
      id: z.string().min(1).max(900),
      repository: repository.nullable(),
      role: z.enum(SKILL_ROLES),
      enabled: z.boolean().nullable(),
    }),
  )
  .handler(({ body }) => saveChoice(getDb(), body))
  .build()
