import { NextRequest, NextResponse } from 'next/server'
import path from 'path'
import { prisma } from '@/lib/db'
import { withAuth, withPermission, withValidation } from '@/lib/middleware/auth'
import { createInstanceSchema } from '@/lib/validations/instance'
import { encrypt } from '@/lib/auth/encryption'
import { registry, ensureRegistryInitialized } from '@/lib/gateway/registry'
import { dockerManager } from '@/lib/docker'
import {
  generateGatewayToken,
  initializeInstanceFiles,
  cleanupInstanceFiles,
} from '@/lib/docker/config-generator'
import type { ModelProviderConfig } from '@/lib/docker/config-generator'
import { decryptCredential } from '@/lib/resources/credential-utils'
import { getProvider } from '@/lib/resources/providers'
import type { ResourceConfig } from '@/types/resource'
import { resolveCompatibleApiType } from '@/lib/resources/api-type'
import { auditLog } from '@/lib/audit'
import type { InstanceStatus, Prisma } from '@/generated/prisma'

const GATEWAY_PORT = 18789          // Container-internal gateway port (fixed)
const BASE_HOST_PORT = 18800        // Host port range starts here (avoids conflict with local OpenClaw on 18789)

// Simple mutex to prevent port race conditions during concurrent instance creation
let portLock: Promise<void> = Promise.resolve()

const instanceSelectFields = {
  id: true,
  name: true,
  description: true,
  gatewayUrl: true,
  containerId: true,
  containerName: true,
  imageName: true,
  dockerConfig: true,
  status: true,
  lastHealthCheck: true,
  healthData: true,
  version: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
} as const

// ─── Helpers ─────────────────────────────────────────────────────────

/** Find the next available host port for gateway binding (serialized to prevent races). */
async function findNextAvailablePort(): Promise<number> {
  // Serialize access: wait for any in-flight port allocation, then hold the lock
  // until our DB record is created (caller must resolve the lock).
  let release!: () => void
  const prev = portLock
  portLock = new Promise<void>((r) => { release = r })
  await prev

  try {
    const instances = await prisma.instance.findMany({
      where: { containerId: { not: null } },
      select: { gatewayUrl: true, dockerConfig: true },
    })

    let maxPort = BASE_HOST_PORT - 1
    for (const inst of instances) {
      // Check dockerConfig.hostPort (Docker-mode instances store host port here)
      const cfg = inst.dockerConfig as Record<string, unknown> | null
      if (cfg && typeof cfg.hostPort === 'number' && cfg.hostPort > maxPort) {
        maxPort = cfg.hostPort
      }
      // Also check gatewayUrl for backward compatibility (host-mode instances)
      try {
        const url = new URL(inst.gatewayUrl.replace(/^ws/, 'http'))
        const port = parseInt(url.port, 10)
        if (port > maxPort) maxPort = port
      } catch {
        // skip invalid URLs
      }
    }

    return maxPort + 1
  } finally {
    release()
  }
}

/** Build the gateway WebSocket URL based on deployment environment. */
function buildGatewayUrl(containerName: string, hostPort: number): string {
  if (process.env.DOCKER_NETWORK) {
    // Running inside Docker — use container DNS name + internal port
    return `ws://${containerName}:${GATEWAY_PORT}`
  }
  // Running on host — use host port mapping
  return `ws://127.0.0.1:${hostPort}`
}

/** Resolve model provider from request body, default Resource, or env defaults. */
async function resolveModelProvider(
  input?: { name: string; apiKey: string; api?: string; baseUrl?: string },
): Promise<ModelProviderConfig | undefined> {
  if (input) return input

  // 1) Prefer default MODEL resource from DB (global default)
  try {
    const resource = await prisma.resource.findFirst({
      where: { type: 'MODEL', isDefault: true, status: { not: 'ERROR' } },
      orderBy: [{ updatedAt: 'desc' }],
      select: { provider: true, credentials: true, config: true },
    })

    if (resource) {
      const providerId = resource.provider
      const apiKey = decryptCredential(resource.credentials)
      const cfg = resource.config as ResourceConfig | null
      const def = getProvider(providerId)

      const baseUrl = (cfg?.baseUrl as string | undefined) ?? def?.baseUrl
      const api = resolveCompatibleApiType(def?.apiType, cfg?.apiType as string | undefined)
      const models = (cfg?.models && cfg.models.length > 0)
        ? cfg.models
        : (def?.defaultModels ?? undefined)

      return { name: providerId, apiKey, ...(api ? { api } : {}), ...(baseUrl ? { baseUrl } : {}), ...(models ? { models } : {}) }
    }
  } catch {
    // ignore — fall back to env defaults
  }

  // 2) Fall back to env defaults (legacy)
  const name = process.env.DEFAULT_MODEL_PROVIDER
  const apiKey = process.env.DEFAULT_MODEL_API_KEY
  if (name && apiKey) {
    return {
      name,
      apiKey,
      api: process.env.DEFAULT_MODEL_API_TYPE || undefined,
      baseUrl: process.env.DEFAULT_MODEL_BASE_URL || undefined,
    }
  }

  return undefined
}

// ─── GET /api/v1/instances — List instances ──────────────────────────

export const GET = withAuth(
  withPermission('instances:view', async (req, { user }) => {
    const url = new URL(req.url)
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'))
    const pageSize = Math.min(100, Math.max(1, parseInt(url.searchParams.get('pageSize') || '20')))
    const statusFilter = url.searchParams.get('status') as InstanceStatus | null
    const search = url.searchParams.get('search') || ''

    const where = {
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(search
        ? { name: { contains: search, mode: 'insensitive' as const } }
        : {}),
    }

    const [instances, total] = await Promise.all([
      prisma.instance.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: instanceSelectFields,
      }),
      prisma.instance.count({ where }),
    ])

    return NextResponse.json({ instances, total, page, pageSize })
  }),
)

// ─── POST /api/v1/instances — Create instance ───────────────────────

export const POST = withAuth(
  withPermission(
    'instances:manage',
    withValidation(createInstanceSchema, async (req, ctx) => {
      const { user, body } = ctx as { user: NonNullable<typeof ctx.user>; body: typeof ctx.body }
      const { name, description } = body
      const mode = body.mode || 'docker'

      // Eagerly initialize registry so it doesn't block the connection test later
      ensureRegistryInitialized().catch(console.error)

      // Check name uniqueness
      const existing = await prisma.instance.findUnique({ where: { name } })
      if (existing) {
        return NextResponse.json({ error: 'Instance name already exists' }, { status: 409 })
      }

      if (mode === 'docker') {
        return await createDockerInstance(req, user, body)
      } else {
        return await createExternalInstance(req, user, body)
      }
    }),
  ),
)

// ─── Docker Mode ─────────────────────────────────────────────────────

async function createDockerInstance(
  req: NextRequest,
  user: { id: string; name: string },
  body: {
    name: string
    description?: string
    docker?: {
      imageName?: string
      env?: Record<string, string>
      restartPolicy?: 'no' | 'always' | 'unless-stopped' | 'on-failure'
      memoryLimit?: number
    }
    modelProvider?: { name: string; apiKey: string; api?: string; baseUrl?: string }
    defaultAgentId?: string
  },
) {
  const { name, description } = body

  // 1. Generate gateway token
  const gatewayToken = generateGatewayToken()

  // 2. Resolve model provider
  const modelProvider = await resolveModelProvider(body.modelProvider)

  // 3. Initialize host files (openclaw.json + directory structure)
  let dataDir: string
  try {
    const result = await initializeInstanceFiles({
      instanceName: name,
      gatewayToken,
      gatewayPort: GATEWAY_PORT,
      modelProvider,
      defaultAgentId: body.defaultAgentId || 'main',
      env: body.docker?.env,
      hostDataDir: 'resolve', // resolved to dataDir inside initializeInstanceFiles
    })
    dataDir = result.dataDir
  } catch (err) {
    return NextResponse.json(
      { error: `Failed to initialize instance files:${(err as Error).message}` },
      { status: 500 },
    )
  }

  // 4. Determine Docker image
  const imageName =
    body.docker?.imageName ||
    process.env.DEFAULT_OPENCLAW_IMAGE ||
    'alpine/openclaw:latest'

  // 5. Pull image if not present
  const exists = await dockerManager.imageExists(imageName)
  if (!exists) {
    try {
      await dockerManager.pullImage(imageName)
    } catch (err) {
      await cleanupInstanceFiles(name).catch(() => {})
      return NextResponse.json(
        { error: `Failed to pull image:${(err as Error).message}` },
        { status: 500 },
      )
    }
  }

  // 6-8. Find host port, create + start container (retry on port conflicts)
  const containerName = `teamclaw-${name}`
  const workspaceHostPath = path.join(dataDir, 'workspace')
  const dockerSock = process.env.DOCKER_SOCKET_PATH || '/var/run/docker.sock'
  let hostPort = await findNextAvailablePort()

  let containerId: string | null = null
  let startErr: Error | null = null

  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      containerId = await dockerManager.createContainer({
        name: containerName,
        imageName,
        volumes: {
          [dataDir]: '/home/node/.openclaw',
          [workspaceHostPath]: '/workspace',
        },
        // Extra binds for sandbox support (Docker-in-Docker):
        // 1. Mount workspace at its host path so OpenClaw sandbox can bind-mount
        //    workspace into sandbox containers using host-resolvable paths.
        // 2. Mount Docker socket for sandbox container management.
        extraBinds: [
          `${workspaceHostPath}:${workspaceHostPath}`,
          `${dockerSock}:/var/run/docker.sock`,
        ],
        portBindings: {
          [`${GATEWAY_PORT}`]: String(hostPort),
        },
        env: {
          OPENCLAW_GATEWAY_TOKEN: gatewayToken,
          ...body.docker?.env,
        },
        restartPolicy: body.docker?.restartPolicy || 'unless-stopped',
        memoryLimit: body.docker?.memoryLimit,
      })

      await dockerManager.startContainer(containerId)
      startErr = null
      break
    } catch (err) {
      startErr = err as Error
      const msg = startErr.message || ''

      // Clean up any partially created container so we can retry safely.
      if (containerId) {
        await dockerManager.removeContainer(containerId, true).catch(() => {})
        containerId = null
      }

      // Retry on common port allocation errors (can happen if orphan containers exist).
      if (msg.includes('port is already allocated') || msg.includes('Bind for 0.0.0.0')) {
        hostPort += 1
        continue
      }

      break
    }
  }

  if (!containerId) {
    await cleanupInstanceFiles(name).catch(() => {})
    return NextResponse.json(
      { error: `Failed to start container:${startErr?.message || 'unknown error'}` },
      { status: 500 },
    )
  }

  // 9. Initialize environment & sandbox support
  try {

    const withTimeout = async <T,>(p: Promise<T>, ms: number, label: string): Promise<T> => {
      return await Promise.race([
        p,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
      ])
    }

    // Ensure OpenClaw can write to its data dir (canvas/cron). Best-effort.
    await withTimeout(dockerManager.fixOpenClawDataDirPermissions(containerId), 5_000, 'fix perms')
      .catch(() => {})

    // Fix common env issues (pip3 PATH, etc.) — best-effort and time-bounded.
    await withTimeout(dockerManager.initContainerEnv(containerId), 15_000, 'init env')
      .catch(() => {})

    // Optional: sandbox support requires outbound network access (Docker static binary download).
    // Keep instance creation fast: only enable when explicitly requested.
    const enableSandbox = (process.env.ENABLE_SANDBOX_SUPPORT || '').toLowerCase() === 'true'
    let needsRestart = false
    if (enableSandbox) {
      try {
        await withTimeout(dockerManager.initSandboxSupport(containerId), 25_000, 'sandbox init')
        needsRestart = true // group changes require restart
      } catch (sandboxErr) {
        // Non-fatal: instance works without sandbox, log and continue
        console.warn(`[instance:create] Sandbox init failed for ${name}:`, (sandboxErr as Error).message)
      }
    }

    if (needsRestart) {
        await withTimeout(dockerManager.restartContainer(containerId), 10_000, 'restart').catch(() => {})
    }
  } catch (err) {
    // Keep container for debugging — create DB record with ERROR status
    const gatewayUrl = buildGatewayUrl(containerName, hostPort)
    const instance = await prisma.instance.create({
      data: {
        name,
        description,
        gatewayUrl,
        gatewayToken: encrypt(gatewayToken),
        containerId,
        containerName,
        imageName,
        dockerConfig: { ...body.docker, hostPort } as Prisma.InputJsonValue,
        status: 'ERROR',
        createdById: user.id,
      },
      select: instanceSelectFields,
    })

    auditLog({
      userId: user.id,
      action: 'INSTANCE_CREATE',
      resource: 'instance',
      resourceId: instance.id,
      details: { name, error: `Failed to start container:${(err as Error).message}` },
      ipAddress: req.headers.get('x-forwarded-for') || 'unknown',
      userAgent: req.headers.get('user-agent') || undefined,
      result: 'FAILURE',
    })

    return NextResponse.json(
      { instance, warning: `Container created but failed to start:${(err as Error).message}` },
      { status: 201 },
    )
  }

  // 9. Compute gateway URL and create DB record (initially OFFLINE)
  const gatewayUrl = buildGatewayUrl(containerName, hostPort)

  const instance = await prisma.instance.create({
    data: {
      name,
      description,
      gatewayUrl,
      gatewayToken: encrypt(gatewayToken),
      containerId,
      containerName,
      imageName,
      dockerConfig: { ...body.docker, hostPort } as Prisma.InputJsonValue,
      status: 'OFFLINE',
      createdById: user.id,
    },
    select: instanceSelectFields,
  })

  // 10. Wait for gateway to initialize, then connect with the real instance ID
  await new Promise((r) => setTimeout(r, 3000))

  try {
    await registry.connect(instance.id, gatewayUrl, gatewayToken)
    await prisma.instance.update({
      where: { id: instance.id },
      data: { status: 'ONLINE' },
    })
  } catch (err) {
    // Container is running but gateway connection failed — stays OFFLINE
    // The start endpoint or health service can recover later
    console.error(`[instance:create] Gateway connect failed for ${name}:`, (err as Error).message)
  }

  // Re-fetch to get the latest status after potential ONLINE update
  const updated = await prisma.instance.findUnique({
    where: { id: instance.id },
    select: instanceSelectFields,
  })

  auditLog({
    userId: user.id,
    action: 'INSTANCE_CREATE',
    resource: 'instance',
    resourceId: instance.id,
    details: { name, mode: 'docker', imageName, gatewayUrl, status: updated?.status ?? 'OFFLINE' },
    ipAddress: req.headers.get('x-forwarded-for') || 'unknown',
    userAgent: req.headers.get('user-agent') || undefined,
    result: 'SUCCESS',
  })

  return NextResponse.json({ instance: updated ?? instance }, { status: 201 })
}

// ─── External Mode ───────────────────────────────────────────────────

async function createExternalInstance(
  req: NextRequest,
  user: { id: string; name: string },
  body: {
    name: string
    description?: string
    gatewayUrl?: string
    gatewayToken?: string
    docker?: {
      imageName?: string
    }
  },
) {
  const { name, description, gatewayUrl, gatewayToken } = body

  // External mode: gatewayUrl and gatewayToken are required (validated by refine)
  if (!gatewayUrl || !gatewayToken) {
    return NextResponse.json(
      { error: 'Gateway URL and Token are required in external mode' },
      { status: 400 },
    )
  }

  // Create DB record first (OFFLINE), then try connecting
  const instance = await prisma.instance.create({
    data: {
      name,
      description,
      gatewayUrl,
      gatewayToken: encrypt(gatewayToken),
      imageName: body.docker?.imageName || 'alpine/openclaw:latest',
      status: 'OFFLINE',
      createdById: user.id,
    },
    select: instanceSelectFields,
  })

  // Try connecting with the real instance ID directly
  try {
    await registry.connect(instance.id, gatewayUrl, gatewayToken)
    await prisma.instance.update({
      where: { id: instance.id },
      data: { status: 'ONLINE' },
    })
  } catch (err) {
    console.error(`[instance:create] External gateway connect failed for ${name}:`, (err as Error).message)
  }

  const updated = await prisma.instance.findUnique({
    where: { id: instance.id },
    select: instanceSelectFields,
  })

  auditLog({
    userId: user.id,
    action: 'INSTANCE_CREATE',
    resource: 'instance',
    resourceId: instance.id,
    details: { name, mode: 'external', gatewayUrl, status: updated?.status ?? 'OFFLINE' },
    ipAddress: req.headers.get('x-forwarded-for') || 'unknown',
    userAgent: req.headers.get('user-agent') || undefined,
    result: 'SUCCESS',
  })

  return NextResponse.json({ instance: updated ?? instance }, { status: 201 })
}
