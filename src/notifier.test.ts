import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { Logger } from './logger';

const readStoredNotificationRouteMock = jest.fn();
const writeStoredNotificationRouteMock = jest.fn();
jest.mock('./session-route-memory', () => ({
  readStoredNotificationRoute: (...args: any[]) => readStoredNotificationRouteMock(...args),
  writeStoredNotificationRoute: (...args: any[]) => writeStoredNotificationRouteMock(...args),
}));

import { EigenFluxNotifier } from './notifier';

const gatewayCall = jest.fn();
jest.mock('openclaw/plugin-sdk/gateway-runtime', () => ({callGatewayFromCli: gatewayCall}));

const sessionStoreSdkMock: {
  updateLastRoute?: jest.Mock;
  deliveryContextFromSession?: jest.Mock;
} = {};
jest.mock('openclaw/plugin-sdk/session-store-runtime', () => sessionStoreSdkMock);

beforeEach(() => {
  sessionStoreSdkMock.updateLastRoute = undefined;
  sessionStoreSdkMock.deliveryContextFromSession = undefined;
});

function createSessionStore() {
  const entries = new Map<string, any>();
  return {
    entries,
    resolveStorePath: jest.fn(() => '/tmp/sessions/main.json'),
    getSessionEntry: jest.fn(({ sessionKey }: any) => entries.get(sessionKey)),
    patchSessionEntry: jest.fn(async (params: any) => {
      const existingEntry = entries.get(params.sessionKey);
      const entry = existingEntry ?? params.fallbackEntry;
      if (!entry) return null;
      const patch = await params.update(entry, { existingEntry });
      if (!patch) return null;
      const updated = { ...entry, ...patch };
      entries.set(params.sessionKey, updated);
      return updated;
    }),
  };
}

function createLogger(): Logger {
  return new Logger({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  });
}

function createApi(overrides: Partial<OpenClawPluginApi> = {}): OpenClawPluginApi {
  return {
    id: 'eigenflux',
    name: 'EigenFlux',
    source: '/tmp/eigenflux',
    config: {},
    pluginConfig: {},
    logger: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
    registerService: jest.fn(),
    ...overrides,
    runtime: { agent: { session: createSessionStore() }, ...overrides.runtime },
  } as unknown as OpenClawPluginApi;
}

function createConfig() {
  return {
    sessionKey: 'agent:main:feishu:direct:ou_123',
    agentId: 'main',
    replyChannel: 'feishu',
    replyTo: 'user:ou_123',
    openclawCliBin: 'openclaw',
  };
}

describe('EigenFluxNotifier', () => {
  beforeEach(() => {
    readStoredNotificationRouteMock.mockReset();
    writeStoredNotificationRouteMock.mockReset();
    readStoredNotificationRouteMock.mockResolvedValue(undefined);
    writeStoredNotificationRouteMock.mockResolvedValue(true);
  });

  test('prefers runtime.subagent delivery when available', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-subagent' });

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith({
      sessionKey: 'agent:main:feishu:direct:ou_123',
      message: '[EIGENFLUX_TEST] payload',
      deliver: true,
      idempotencyKey: expect.any(String),
      lane: 'eigenflux-bg',
    });
  });

  test('silent delivery runs the subagent with deliver:false and skips heartbeat', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-silent' });
    const enqueueSystemEvent = jest.fn().mockReturnValue(true);
    const requestHeartbeatNow = jest.fn();

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run },
          system: { enqueueSystemEvent, requestHeartbeatNow },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(
      notifier.deliver('[EIGENFLUX_TEST] silent', { silent: true })
    ).resolves.toBe(true);

    // Agent loop still runs (so it can call the CLI) — but with delivery off.
    expect(run).toHaveBeenCalledWith({
      sessionKey: 'agent:main:feishu:direct:ou_123',
      message: '[EIGENFLUX_TEST] silent',
      deliver: false,
      idempotencyKey: expect.any(String),
      lane: 'eigenflux-bg',
    });
    // Heartbeat fallback surfaces in the user's main session: must NOT fire.
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    expect(requestHeartbeatNow).not.toHaveBeenCalled();
  });

  test('on waitForRun timeout: reports failure without fallback (older host, no tasks API)', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-subagent-pending' });
    const waitForRun = jest.fn().mockResolvedValue({ status: 'timeout' });
    const runCommandWithTimeout = jest.fn();

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, waitForRun },
          system: { runCommandWithTimeout },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(waitForRun).toHaveBeenCalledTimes(1);
    // Fallbacks must not run — retrying via CLI would re-run the loop and dup-deliver.
    expect(runCommandWithTimeout).not.toHaveBeenCalled();
  });

  test('on waitForRun timeout: cancels the orphaned run via tasks.runs', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-stuck' });
    const waitForRun = jest.fn().mockResolvedValue({ status: 'timeout' });
    const cancel = jest.fn().mockResolvedValue({ found: true, cancelled: true });
    // list() returns the run keyed by runId; its `id` is the taskId cancel needs.
    const list = jest.fn().mockReturnValue([
      { id: 'task-other', runId: 'run-unrelated', startedAt: Date.now() },
      { id: 'task-stuck', runId: 'run-stuck', startedAt: Date.now() - 20_000 },
    ]);
    const bindSession = jest.fn().mockReturnValue({ list, cancel });
    const runCommandWithTimeout = jest.fn();

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, waitForRun },
          tasks: { runs: { bindSession } },
          system: { runCommandWithTimeout },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(false);
    expect(bindSession).toHaveBeenCalledWith({ sessionKey: 'agent:main:feishu:direct:ou_123' });
    expect(waitForRun).toHaveBeenCalledWith({ runId: 'run-stuck', timeoutMs: 480_000 });
    // Cancels the matching run by its taskId — not the unrelated one.
    expect(cancel).toHaveBeenCalledWith({ taskId: 'task-stuck', cfg: expect.anything() });
    // Still no CLI fallback (would dup-deliver).
    expect(runCommandWithTimeout).not.toHaveBeenCalled();
  });

  test('recognizes completion even when the task registry never exposes the run', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-completed' });
    const waitForRun = jest.fn().mockResolvedValue({ status: 'ok' });
    const cancel = jest.fn();
    const list = jest.fn().mockReturnValue([]);
    const bindSession = jest.fn().mockReturnValue({ list, cancel });

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, waitForRun },
          tasks: { runs: { bindSession } },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] completed payload')).resolves.toBe(true);
    expect(waitForRun).toHaveBeenCalledWith({ runId: 'run-completed', timeoutMs: 480_000 });
    expect(bindSession).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  test('falls back to runtime command agent when waitForRun reports error', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-subagent-fail' });
    const waitForRun = jest
      .fn()
      .mockResolvedValue({ status: 'error', error: 'channel delivery failed' });
    const runCommandWithTimeout = jest.fn().mockResolvedValue({
      code: 0,
      stdout: 'ok',
      stderr: '',
    });

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, waitForRun },
          system: { runCommandWithTimeout },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);
    expect(runCommandWithTimeout).toHaveBeenCalledWith(
      expect.arrayContaining(['openclaw', 'agent', '--deliver']),
      { timeoutMs: 15000 }
    );
  });

  test('falls back to runtime command agent when runtime.subagent is unavailable', async () => {
    const runCommandWithTimeout = jest.fn().mockResolvedValue({
      code: 0,
      stdout: 'ok',
      stderr: '',
    });

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          system: { runCommandWithTimeout },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);
    expect(runCommandWithTimeout).toHaveBeenCalledWith(
      [
        'openclaw',
        'agent',
        '--message',
        '[EIGENFLUX_TEST] payload',
        '--agent',
        'main',
        '--deliver',
        '--reply-channel',
        'feishu',
        '--reply-to',
        'user:ou_123',
      ],
      { timeoutMs: 15000 }
    );
  });

  test('falls back to runtime heartbeat when command path is unavailable', async () => {
    const enqueueSystemEvent = jest.fn().mockReturnValue(true);
    const requestHeartbeatNow = jest.fn();
    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          system: {
            enqueueSystemEvent,
            requestHeartbeatNow,
          },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);
    expect(enqueueSystemEvent).toHaveBeenCalledWith('[EIGENFLUX_TEST] payload', {
      sessionKey: 'agent:main:feishu:direct:ou_123',
      deliveryContext: {
        channel: 'feishu',
        to: 'user:ou_123',
      },
    });
    expect(requestHeartbeatNow).toHaveBeenCalledWith({
      reason: 'plugin:eigenflux',
      coalesceMs: 0,
      agentId: 'main',
      sessionKey: 'agent:main:feishu:direct:ou_123',
    });
  });

  test('deliverToMainSession recovers reply target from remembered route when config has none', async () => {
    // The feed poller's config carries no reply target; without recovery the
    // enqueued system event would have deliveryContext=none and the main
    // session's heartbeat reply would never reach the user.
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eigenflux-main-session-'));
    const sessionStorePath = path.join(stateDir, 'sessions.json');
    fs.writeFileSync(sessionStorePath, JSON.stringify({}), 'utf-8');

    readStoredNotificationRouteMock.mockResolvedValue({
      sessionKey: 'agent:main:feishu:direct:ou_123',
      agentId: 'main',
      replyChannel: 'feishu',
      replyTo: 'user:ou_123',
      replyAccountId: 'default',
    });

    const enqueueSystemEvent = jest.fn().mockReturnValue(true);
    const requestHeartbeatNow = jest.fn();
    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          system: { enqueueSystemEvent, requestHeartbeatNow },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      {
        ...createConfig(),
        sessionKey: 'main',
        replyChannel: undefined,
        replyTo: undefined,
        replyAccountId: undefined,
        sessionStorePath,
      }
    );

    await expect(notifier.deliverToMainSession('[EIGENFLUX_TEST] payload')).resolves.toBe(true);
    // The event must be enqueued under the CANONICAL session key from the
    // remembered route, NOT the config alias "main": the host bridge does not
    // canonicalize on enqueue, while every consumer (heartbeat runner,
    // user-message runs) drains the canonical key — an alias-keyed event would
    // never be drained. Reply target is borrowed from the same route.
    expect(enqueueSystemEvent).toHaveBeenCalledWith('[EIGENFLUX_TEST] payload', {
      sessionKey: 'agent:main:feishu:direct:ou_123',
      deliveryContext: {
        channel: 'feishu',
        to: 'user:ou_123',
        accountId: 'default',
      },
    });
    expect(requestHeartbeatNow).toHaveBeenCalledWith({
      reason: 'plugin:eigenflux',
      coalesceMs: 0,
      agentId: 'main',
      sessionKey: 'agent:main:feishu:direct:ou_123',
    });

    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  describe('isMainRouteBusy', () => {
    function createBusyProbe(runtime: Record<string, unknown>) {
      return new EigenFluxNotifier(
        createApi({ runtime: runtime as unknown as OpenClawPluginApi['runtime'] }),
        createLogger(),
        createConfig()
      );
    }

    test('terminal task history alone does NOT count as busy', async () => {
      const list = jest.fn().mockReturnValue([
        { id: 't1', runId: 'r1', status: 'succeeded', endedAt: 111 },
        { id: 't2', runId: 'r2', status: 'timed_out', endedAt: 222 },
      ]);
      const notifier = createBusyProbe({
        tasks: { runs: { bindSession: () => ({ list, cancel: jest.fn() }) } },
      });
      await expect(notifier.isMainRouteBusy(90_000)).resolves.toBe(false);
    });

    test('a task without endedAt counts as busy', async () => {
      const list = jest.fn().mockReturnValue([
        { id: 't1', runId: 'r1', status: 'succeeded', endedAt: 111 },
        { id: 't2', runId: 'r2', status: 'running' }, // no endedAt → live
      ]);
      const notifier = createBusyProbe({
        tasks: { runs: { bindSession: () => ({ list, cancel: jest.fn() }) } },
      });
      await expect(notifier.isMainRouteBusy(90_000)).resolves.toBe(true);
    });

    test('fresh session updatedAt counts as busy; stale does not', async () => {
      const getSessionEntry = jest
        .fn()
        .mockReturnValueOnce({ updatedAt: Date.now() - 5_000 })   // fresh
        .mockReturnValueOnce({ updatedAt: Date.now() - 120_000 }); // stale
      const notifier = createBusyProbe({
        agent: { session: { getSessionEntry } },
      });
      await expect(notifier.isMainRouteBusy(90_000)).resolves.toBe(true);
      await expect(notifier.isMainRouteBusy(90_000)).resolves.toBe(false);
    });

    test('no busy APIs at all → idle (degrades to immediate push)', async () => {
      const notifier = createBusyProbe({});
      await expect(notifier.isMainRouteBusy(90_000)).resolves.toBe(false);
    });
  });

  test('prefers direct session over newer group session when scanning session store', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eigenflux-session-store-'));
    const sessionStorePath = path.join(stateDir, 'sessions.json');
    fs.writeFileSync(
      sessionStorePath,
      JSON.stringify({
        'agent:main:main': {
          updatedAt: 100,
          deliveryContext: { channel: 'webchat' },
        },
        'agent:main:feishu:direct:ou_older': {
          updatedAt: 200,
          deliveryContext: {
            channel: 'feishu',
            to: 'user:ou_older',
            accountId: 'default',
          },
        },
        'agent:main:feishu:group:oc_latest': {
          updatedAt: 300,
          deliveryContext: {
            channel: 'feishu',
            to: 'chat:oc_latest',
            accountId: 'default',
          },
        },
      }),
      'utf-8'
    );

    const run = jest.fn().mockResolvedValue({ runId: 'run-external-session' });
    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      {
        ...createConfig(),
        sessionKey: 'main',
        replyChannel: undefined,
        replyTo: undefined,
        replyAccountId: undefined,
        sessionStorePath,
      }
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith({
      sessionKey: 'agent:main:feishu:direct:ou_older',
      message: '[EIGENFLUX_TEST] payload',
      deliver: true,
      idempotencyKey: expect.any(String),
      lane: 'eigenflux-bg',
    });

    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  test('normalizes explicit reply targets from session store before CLI fallback', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eigenflux-session-store-'));
    const sessionStorePath = path.join(stateDir, 'sessions.json');
    fs.writeFileSync(
      sessionStorePath,
      JSON.stringify({
        'agent:main:feishu:direct:ou_123': {
          updatedAt: 300,
          deliveryContext: {
            channel: 'feishu',
            to: 'user:ou_123',
            accountId: 'default',
          },
        },
      }),
      'utf-8'
    );

    const runCommandWithTimeout = jest.fn().mockResolvedValue({
      code: 0,
      stdout: 'ok',
      stderr: '',
    });

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          system: { runCommandWithTimeout },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      {
        ...createConfig(),
        sessionKey: 'main',
        replyChannel: 'feishu',
        replyTo: 'user:ou_123',
        sessionStorePath,
      }
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);
    expect(runCommandWithTimeout).toHaveBeenCalledWith(
      [
        'openclaw',
        'agent',
        '--message',
        '[EIGENFLUX_TEST] payload',
        '--agent',
        'main',
        '--deliver',
        '--reply-channel',
        'feishu',
        '--reply-to',
        'user:ou_123',
        '--reply-account',
        'default',
      ],
      { timeoutMs: 15000 }
    );

    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  test('remembers the resolved route after a successful delivery', async () => {
    const runtimeStoreMock = { get: jest.fn(), set: jest.fn() };
    const run = jest.fn().mockResolvedValue({ runId: 'run-subagent-memory' });
    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      {
        ...createConfig(),
        store: runtimeStoreMock,
        serverName: 'eigenflux',
      }
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);

    expect(writeStoredNotificationRouteMock).toHaveBeenCalledTimes(1);
    const [store, server, route] = writeStoredNotificationRouteMock.mock.calls[0];
    expect(store).toBe(runtimeStoreMock);
    expect(server).toBe('eigenflux');
    expect(route).toMatchObject({
      sessionKey: 'agent:main:feishu:direct:ou_123',
      agentId: 'main',
      replyChannel: 'feishu',
      replyTo: 'user:ou_123',
    });
  });

  test('re-resolves fresh route and retries delivery when remembered route fails', async () => {
    readStoredNotificationRouteMock.mockResolvedValue({
      sessionKey: 'agent:main:feishu:direct:ou_stale',
      agentId: 'main',
      replyChannel: 'feishu',
      replyTo: 'user:ou_stale',
      replyAccountId: 'default',
      updatedAt: 1,
    });

    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eigenflux-retry-'));
    const sessionStorePath = path.join(stateDir, 'sessions.json');
    fs.writeFileSync(
      sessionStorePath,
      JSON.stringify({
        'agent:main:feishu:direct:ou_fresh': {
          updatedAt: 500,
          deliveryContext: {
            channel: 'feishu',
            to: 'user:ou_fresh',
            accountId: 'default',
          },
        },
      }),
      'utf-8'
    );

    const run = jest
      .fn()
      .mockRejectedValueOnce(new Error('session expired'))
      .mockResolvedValueOnce({ runId: 'run-fresh' });

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      {
        ...createConfig(),
        eigenfluxBin: 'eigenflux',
        serverName: 'eigenflux',
        sessionKey: 'main',
        replyChannel: undefined,
        replyTo: undefined,
        replyAccountId: undefined,
        sessionStorePath,
      }
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);

    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0].sessionKey).toBe('agent:main:feishu:direct:ou_stale');
    expect(run.mock.calls[1][0].sessionKey).toBe('agent:main:feishu:direct:ou_fresh');

    expect(writeStoredNotificationRouteMock).toHaveBeenCalledTimes(1);
    const [, , savedRoute] = writeStoredNotificationRouteMock.mock.calls[0];
    expect(savedRoute.sessionKey).toBe('agent:main:feishu:direct:ou_fresh');

    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  test('does not overwrite remembered external routes with an internal main fallback', async () => {
    readStoredNotificationRouteMock.mockResolvedValue({
      sessionKey: 'agent:main:feishu:group:oc_saved',
      agentId: 'main',
      replyChannel: 'feishu',
      replyTo: 'chat:oc_saved',
      replyAccountId: 'default',
      updatedAt: 1,
    });

    const run = jest.fn().mockResolvedValue({ runId: 'run-subagent-main' });
    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      {
        ...createConfig(),
        eigenfluxBin: 'eigenflux',
        serverName: 'eigenflux',
        sessionKey: 'main',
        agentId: 'main',
        replyChannel: undefined,
        replyTo: undefined,
        replyAccountId: undefined,
      }
    );

    await expect(notifier.deliver('[EIGENFLUX_TEST] payload')).resolves.toBe(true);

    expect(writeStoredNotificationRouteMock).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: 'agent:main:feishu:group:oc_saved' })
    );
  });

  test('persists a legacy agent:<id>:main DM route after delivery', async () => {
    const runSpy = jest.fn().mockResolvedValue({ runId: 'run-1' });
    const waitSpy = jest.fn().mockResolvedValue({ status: 'ok' });
    const api = createApi({
      runtime: {
        subagent: { run: runSpy, waitForRun: waitSpy },
      } as any,
    });

    const notifier = new EigenFluxNotifier(api, createLogger(), {
      ...createConfig(),
      sessionKey: 'agent:main:main',
      replyChannel: 'feishu',
      replyTo: 'user:ou_legacy',
      replyAccountId: 'default',
      openclawCliBin: 'openclaw',
      routeOverrides: {
        sessionKey: true,
        agentId: true,
        replyChannel: true,
        replyTo: true,
        replyAccountId: true,
      },
    } as any);

    const ok = await notifier.deliver('hello');
    expect(ok).toBe(true);
    expect(writeStoredNotificationRouteMock).toHaveBeenCalled();
    const savedRoute = writeStoredNotificationRouteMock.mock.calls[0][2];
    expect(savedRoute.sessionKey).toBe('agent:main:main');
    expect(savedRoute.replyTo).toBe('user:ou_legacy');
  });

  test('does NOT persist a route with an internal sessionKey (heartbeat)', async () => {
    const runSpy = jest.fn().mockResolvedValue({ runId: 'run-2' });
    const waitSpy = jest.fn().mockResolvedValue({ status: 'ok' });
    const api = createApi({
      runtime: {
        subagent: { run: runSpy, waitForRun: waitSpy },
      } as any,
    });

    const notifier = new EigenFluxNotifier(api, createLogger(), {
      ...createConfig(),
      sessionKey: 'agent:main:heartbeat',
      replyChannel: 'feishu',
      replyTo: 'user:ou_x',
      replyAccountId: 'default',
      openclawCliBin: 'openclaw',
      routeOverrides: {
        sessionKey: true,
        agentId: true,
        replyChannel: true,
        replyTo: true,
        replyAccountId: true,
      },
    } as any);

    await notifier.deliver('hello');
    expect(writeStoredNotificationRouteMock).not.toHaveBeenCalled();
  });

  test('does NOT persist a route missing replyChannel', async () => {
    const runSpy = jest.fn().mockResolvedValue({ runId: 'run-3' });
    const waitSpy = jest.fn().mockResolvedValue({ status: 'ok' });
    const api = createApi({
      runtime: {
        subagent: { run: runSpy, waitForRun: waitSpy },
      } as any,
    });

    const notifier = new EigenFluxNotifier(api, createLogger(), {
      ...createConfig(),
      sessionKey: 'agent:main:main',
      replyChannel: undefined,
      replyTo: undefined,
      replyAccountId: undefined,
      openclawCliBin: 'openclaw',
      routeOverrides: {
        sessionKey: true,
        agentId: true,
        replyChannel: true,
        replyTo: true,
        replyAccountId: true,
      },
    } as any);

    await notifier.deliver('hello');
    expect(writeStoredNotificationRouteMock).not.toHaveBeenCalled();
  });

  test('uses one-shot session derived from targetSessionKey prefix', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-oneshot' });
    const deleteSession = jest.fn().mockResolvedValue(undefined);

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, deleteSession },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(
      notifier.deliver('[EIGENFLUX_FEED_PAYLOAD] test', {
        targetSessionKey: 'eigenflux:feed:eigenflux',
      })
    ).resolves.toBe(true);

    // sessionKey should start with the prefix but have a random suffix
    const callArgs = run.mock.calls[0]?.[0];
    expect(callArgs.sessionKey).toMatch(/^eigenflux:feed:eigenflux:\d+-[a-f0-9]{8}$/);
    expect(callArgs.message).toBe('[EIGENFLUX_FEED_PAYLOAD] test');
    expect(callArgs.deliver).toBe(true);
  });

  test('a host session identity rejection remains a failed isolated Feed delivery without main-session fallback', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-session-conflict' });
    const waitForRun = jest.fn().mockResolvedValue({
      status: 'error', error: 'Session changed while starting work. Retry. | SESSION_WORK_START_CHANGED',
    });
    const enqueueSystemEvent = jest.fn();
    const notifier = new EigenFluxNotifier(createApi({ runtime: {
      subagent: { run, waitForRun }, system: { enqueueSystemEvent },
    } as unknown as OpenClawPluginApi['runtime'] }), createLogger(), createConfig());

    await expect(notifier.deliver('[EIGENFLUX_FEED_PAYLOAD] test', {
      targetSessionKey: 'eigenflux:feed:eigenflux', lane: 'subagent',
    })).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].sessionKey).toMatch(/^eigenflux:feed:eigenflux:/);
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
  });

  test('uses a stable persistent PM session and conversation-specific lane without cleanup', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-pm' });
    const deleteSession = jest.fn().mockResolvedValue(undefined);

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, deleteSession },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await expect(
      notifier.deliver('[EIGENFLUX_MSG_PAYLOAD] test', {
        persistentSessionKey: 'eigenflux:pm:server:conversation',
        lane: 'eigenflux-pm:server:conversation',
      })
    ).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith({
      sessionKey: 'eigenflux:pm:server:conversation',
      message: '[EIGENFLUX_MSG_PAYLOAD] test',
      deliver: true,
      idempotencyKey: expect.any(String),
      lane: 'eigenflux-pm:server:conversation',
    });
    expect(deleteSession).not.toHaveBeenCalled();
    expect(writeStoredNotificationRouteMock).not.toHaveBeenCalled();
  });

  test('deletes one-shot session after successful delivery', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-cleanup' });
    const deleteSession = jest.fn().mockResolvedValue(undefined);

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, deleteSession },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await notifier.deliver('[EIGENFLUX_FEED_PAYLOAD] test', {
      targetSessionKey: 'eigenflux:feed:eigenflux',
    });

    expect(deleteSession).toHaveBeenCalledTimes(1);
    const deletedKey = deleteSession.mock.calls[0]?.[0]?.sessionKey;
    expect(deletedKey).toMatch(/^eigenflux:feed:eigenflux:\d+-[a-f0-9]{8}$/);
    expect(deleteSession.mock.calls[0]?.[0]?.deleteTranscript).toBe(true);
  });

  test('deletes one-shot session even when delivery fails', async () => {
    // No subagent available — delivery fails
    const deleteSession = jest.fn().mockResolvedValue(undefined);

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { deleteSession },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    const result = await notifier.deliver('[EIGENFLUX_FEED_PAYLOAD] test', {
      targetSessionKey: 'eigenflux:feed:eigenflux',
    });

    expect(result).toBe(false);
    // Session should still be cleaned up
    expect(deleteSession).toHaveBeenCalledTimes(1);
  });

  test('does NOT remember route when targetSessionKey is used', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-no-remember' });
    const deleteSession = jest.fn().mockResolvedValue(undefined);

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, deleteSession },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await notifier.deliver('[EIGENFLUX_FEED_PAYLOAD] test', {
      targetSessionKey: 'eigenflux:feed:eigenflux',
    });

    expect(writeStoredNotificationRouteMock).not.toHaveBeenCalled();
  });

  test('skips heartbeat fallbacks when targetSessionKey is provided', async () => {
    const runtimeCommand = jest.fn().mockResolvedValue({ code: 1, stderr: 'fail' });
    const enqueueSystemEvent = jest.fn().mockReturnValue(true);
    const requestHeartbeatNow = jest.fn();
    const deleteSession = jest.fn().mockResolvedValue(undefined);

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { deleteSession },
          system: {
            runCommandWithTimeout: runtimeCommand,
            enqueueSystemEvent,
            requestHeartbeatNow,
          },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    await notifier.deliver('[EIGENFLUX_FEED_PAYLOAD] test', {
      targetSessionKey: 'eigenflux:feed:eigenflux',
    });

    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    expect(requestHeartbeatNow).not.toHaveBeenCalled();
  });

  test('gracefully degrades when deleteSession is not available on runtime', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-no-delete' });
    // subagent has run but NO deleteSession
    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    const result = await notifier.deliver('[EIGENFLUX_FEED_PAYLOAD] test', {
      targetSessionKey: 'eigenflux:feed:eigenflux',
    });

    // Delivery should succeed even without deleteSession
    expect(result).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('deliver returns original result when deleteSession throws', async () => {
    const run = jest.fn().mockResolvedValue({ runId: 'run-delete-throws' });
    const deleteSession = jest.fn().mockRejectedValue(new Error('delete RPC failed'));

    const notifier = new EigenFluxNotifier(
      createApi({
        runtime: {
          subagent: { run, deleteSession },
        } as unknown as OpenClawPluginApi['runtime'],
      }),
      createLogger(),
      createConfig()
    );

    // Delivery should still return true — deleteSession failure is swallowed
    const result = await notifier.deliver('[EIGENFLUX_FEED_PAYLOAD] test', {
      targetSessionKey: 'eigenflux:feed:eigenflux',
    });

    expect(result).toBe(true);
    expect(deleteSession).toHaveBeenCalledTimes(1);
  });

  describe('seeds deliveryContext for isolated sessions', () => {
    test('fake store does not patch a missing entry without fallbackEntry', async () => {
      const store = createSessionStore();
      const update = jest.fn(() => ({ lastTo: 'user:ou_123' }));
      expect(await store.patchSessionEntry({ sessionKey: 'missing', update })).toBeNull();
      expect(update).not.toHaveBeenCalled();
      expect(store.getSessionEntry({ sessionKey: 'missing' })).toBeUndefined();
    });

    test.each(['new', 'legacy'])('%s host preserves the resolved thread and rejects a missing thread on read-back', async (host) => {
      for (const { channel, id, kind } of [
        { channel: 'telegram', id: 42, kind: 'topic' },
        { channel: 'telegram', id: 0, kind: 'topic' },
        { channel: 'slack', id: '1710000000.000123', kind: 'thread' },
      ]) {
        const store = createSessionStore();
        const thread = { id, kind, source: 'session' };
        const listSessionEntries = jest.fn(() => [{ sessionKey: 'agent:main:main', entry: {
          chatType: 'direct', delivery: { kind: 'external',
            context: { channel, to: 'target', accountId: 'default', threadId: id },
            route: { thread }, origin: { provider: channel, to: 'target' } },
        } }]);
        if (host === 'new') {
          sessionStoreSdkMock.updateLastRoute = jest.fn(async ({ sessionKey, storePath, route, ...context }) => {
            store.entries.set(sessionKey, { delivery: { kind: 'external', context, route } });
          });
          sessionStoreSdkMock.deliveryContextFromSession = jest.fn(entry => entry?.delivery?.context);
        }
        const run = jest.fn(async ({ sessionKey }) => {
          const entry = store.entries.get(sessionKey);
          expect(entry?.delivery?.context ?? entry?.deliveryContext).toMatchObject({ channel, to: 'target', threadId: id });
          return { runId: 'thread-run' };
        });
        const notifier = new EigenFluxNotifier(createApi({ runtime: {
          subagent: { run }, agent: { session: { ...store, listSessionEntries } },
        } as any }), createLogger(), {
          sessionKey: 'main', agentId: 'main', sessionStorePath: '/tmp/sessions/main.json', openclawCliBin: 'openclaw',
        });
        await expect(notifier.deliver('Feed', { targetSessionKey: 'eigenflux:feed:test' })).resolves.toBe(true);
        const key = run.mock.calls[0][0].sessionKey;
        expect(key).toMatch(/^agent:main:eigenflux:feed:test:/);
        expect(listSessionEntries).toHaveBeenCalledWith({ agentId: 'main', storePath: '/tmp/sessions/main.json', readOnly: true });
        if (host === 'new') {
          expect(store.patchSessionEntry).not.toHaveBeenCalled();
          expect(store.entries.get(key).delivery.route.thread).toEqual(thread);
        } else {
          expect(store.entries.get(key).lastThreadId).toBe(id);
        }
        store.getSessionEntry.mockReturnValueOnce({
          delivery: { context: { channel, to: 'target', accountId: 'default' } },
          deliveryContext: { channel, to: 'target', accountId: 'default' },
        });
        await expect(notifier.deliver('Feed', { targetSessionKey: 'eigenflux:feed:test' })).resolves.toBe(false);
        expect(run).toHaveBeenCalledTimes(1);
      }
    });

    test.each(['new', 'legacy'])('%s host writes and verifies the route before running', async (host) => {
      const store = createSessionStore();
      if (host === 'new') {
        sessionStoreSdkMock.updateLastRoute = jest.fn(async ({ sessionKey, storePath, ...context }) => {
          store.entries.set(sessionKey, { delivery: { kind: 'external', context } });
        });
        sessionStoreSdkMock.deliveryContextFromSession = jest.fn(entry => entry?.delivery?.context);
      }
      const run = jest.fn(async ({ sessionKey }) => {
        const entry = store.entries.get(sessionKey);
        expect(entry?.delivery?.context ?? entry?.deliveryContext).toEqual({
          channel: 'feishu', to: 'user:ou_123', accountId: 'default',
        });
        expect(store.getSessionEntry).toHaveBeenCalledWith({
          agentId: 'main', sessionKey, storePath: '/tmp/sessions/main.json',
        });
        return { runId: 'run-seed' };
      });
      const logger = createLogger();
      const info = jest.spyOn(logger, 'info');
      const notifier = new EigenFluxNotifier(createApi({
        config: { session: { store: 'sessions' } } as any,
        runtime: { subagent: { run }, agent: { session: store } } as any,
      }), logger, { ...createConfig(), replyAccountId: 'default' });

      await expect(notifier.deliver('payload', { targetSessionKey: 'eigenflux:feed:eigenflux' })).resolves.toBe(true);
      expect(store.resolveStorePath).toHaveBeenCalledWith('sessions', { agentId: 'main' });
      const sessionKey = run.mock.calls[0][0].sessionKey;
      if (host === 'new') {
        expect(sessionStoreSdkMock.updateLastRoute).toHaveBeenCalledWith({
          storePath: '/tmp/sessions/main.json', sessionKey,
          channel: 'feishu', to: 'user:ou_123', accountId: 'default',
        });
        expect(store.patchSessionEntry).not.toHaveBeenCalled();
        expect(sessionStoreSdkMock.deliveryContextFromSession).toHaveBeenCalledWith(store.entries.get(sessionKey));
      } else {
        expect(store.patchSessionEntry).toHaveBeenCalledTimes(1);
        expect(store.patchSessionEntry.mock.calls[0][0].fallbackEntry).toEqual({
          sessionId: expect.any(String), updatedAt: expect.any(Number),
        });
        expect(store.entries.get(sessionKey)).toMatchObject({
          lastChannel: 'feishu', lastTo: 'user:ou_123', lastAccountId: 'default',
        });
      }
      expect(info).toHaveBeenCalledWith(expect.stringContaining('Seeded deliveryContext'));
    });

    test.each(['pm', 'friend', 'order'])('%s does not run or checkpoint when verification fails, and can retry', async (kind) => {
      const store = createSessionStore();
      store.getSessionEntry.mockReturnValueOnce(undefined);
      const run = jest.fn().mockResolvedValue({ runId: 'run-retry' });
      const checkpoint = jest.fn();
      const logger = createLogger();
      const error = jest.spyOn(logger, 'error');
      const info = jest.spyOn(logger, 'info');
      const notifier = new EigenFluxNotifier(createApi({ runtime: {
        subagent: { run, waitForRun: jest.fn().mockResolvedValue({ status: 'ok' }) },
        agent: { session: store },
      } as any }), logger, createConfig());
      const deliver = () => kind === 'order'
        ? notifier.deliverOrder('order', { key: 'order-1', receipt: { status: 'queued' }, checkpoint })
        : notifier.deliver(kind, { persistentSessionKey: `agent:main:eigenflux:${kind}:1` });

      await expect(deliver()).resolves.toBe(false);
      expect(run).not.toHaveBeenCalled();
      expect(checkpoint).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('read-back did not confirm'));
      expect(info).not.toHaveBeenCalledWith(expect.stringContaining('Seeded'));
      await expect(deliver()).resolves.toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
    });

    test.each(['missing API', 'null write', 'write error', 'stale target', 'legacy fields on new host'])(
      'blocks delivery for %s', async (failure) => {
        const store = createSessionStore();
        if (failure === 'null write') store.patchSessionEntry.mockResolvedValue(null);
        if (failure === 'write error') store.patchSessionEntry.mockRejectedValue(new Error('write failed'));
        if (failure === 'stale target') store.getSessionEntry.mockReturnValue({ deliveryContext: { channel: 'feishu', to: 'wrong' } });
        if (failure === 'legacy fields on new host') {
          sessionStoreSdkMock.deliveryContextFromSession = jest.fn(entry => entry?.delivery?.context);
        }
        const run = jest.fn();
        const notifier = new EigenFluxNotifier(createApi({ runtime: {
          subagent: { run }, agent: failure === 'missing API' ? undefined : { session: store },
        } as any }), createLogger(), createConfig());
        await expect(notifier.deliver('payload', { targetSessionKey: 'eigenflux:feed:test' })).resolves.toBe(false);
        expect(run).not.toHaveBeenCalled();
      }
    );

    test('silent isolated runs do not require a delivery target or store', async () => {
      const run = jest.fn().mockResolvedValue({ runId: 'silent' });
      const notifier = new EigenFluxNotifier(createApi({ runtime: {
        subagent: { run }, agent: undefined,
      } as any }), createLogger(), createConfig());
      await expect(notifier.deliver('payload', { targetSessionKey: 'eigenflux:profile:test', silent: true })).resolves.toBe(true);
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ deliver: false }));
    });
  });
});


test('Feed retains the original run when timeout cancellation is unavailable', async () => {
  jest.useFakeTimers();
  const run=jest.fn().mockResolvedValue({runId:'feed-original'});
  const waitForRun=jest.fn().mockResolvedValueOnce({status:'timeout'}).mockResolvedValueOnce({status:'ok'});
  const notifier=new EigenFluxNotifier(createApi({runtime:{subagent:{run,waitForRun}} as any}),createLogger(),createConfig());
  let done=false;
  const delivery=notifier.deliver('same payload',{lane:'subagent'}).then(result=>{done=true;return result;});
  try {
    await jest.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(await delivery).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(waitForRun.mock.calls.map(call=>call[0].runId)).toEqual(['feed-original','feed-original']);
  } finally {jest.useRealTimers();}
});


test('shutdown ends Feed observation without resubmitting an unresolved run', async () => {
  jest.useFakeTimers();
  const run=jest.fn().mockResolvedValue({runId:'feed-shutdown'});
  const waitForRun=jest.fn().mockReturnValue(new Promise(()=>{}));
  const notifier=new EigenFluxNotifier(createApi({runtime:{subagent:{run,waitForRun}} as any}),createLogger(),createConfig());
  const delivery=notifier.deliver('same payload',{lane:'subagent'});
  try {
    await jest.advanceTimersByTimeAsync(0);
    expect(waitForRun).toHaveBeenCalledTimes(1);
    notifier.stopFeedObservation();
    expect(await delivery).toBe(false);
    expect(await notifier.deliver('same payload',{lane:'subagent'})).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {jest.useRealTimers();}
});

describe('Feed run observation bound', () => {
  const ROUND_MS = 480_000;
  const PAUSE_MS = 30_000;
  const timedOutWait = () => jest.fn(({timeoutMs}: {timeoutMs: number}) =>
    new Promise(resolve => setTimeout(() => resolve({status: 'timeout'}), timeoutMs)));

  test.each([
    ['without runtime.tasks.runs', undefined],
    ['when the task is not listed', {runs: {bindSession: () => ({list: () => [], cancel: jest.fn()})}}],
  ])('retains capacity beyond three rounds %s until the host confirms completion', async (_label, tasks) => {
    jest.useFakeTimers();
    const spies = {info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()};
    const run = jest.fn().mockResolvedValue({runId: 'feed-stuck'});
    const waitForRun = timedOutWait();
    const notifier = new EigenFluxNotifier(
      createApi({runtime: {subagent: {run, waitForRun}, ...(tasks ? {tasks} : {})} as any}),
      new Logger(spies),
      createConfig()
    );
    let settled = false;
    const delivery = notifier.deliver('same payload', {lane: 'subagent'});
    const outcome = delivery.then(() => 'resolved', error => error);
    void outcome.then(() => { settled = true; });
    try {
      await jest.advanceTimersByTimeAsync(3 * ROUND_MS + PAUSE_MS);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(PAUSE_MS);
      expect(settled).toBe(false);
      const next = notifier.deliver('next payload', {lane: 'subagent'});
      await jest.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      waitForRun.mockImplementation(async () => ({status: 'ok'}));
      run.mockResolvedValue({runId: 'feed-next'});
      await jest.advanceTimersByTimeAsync(PAUSE_MS);
      expect(await delivery).toBe(true);
      expect(await next).toBe(true);
      expect(run).toHaveBeenCalledTimes(2);
      expect(waitForRun.mock.calls.map(([params]) => (params as {runId?: string}).runId))
        .toEqual(['feed-stuck', 'feed-stuck', 'feed-stuck', 'feed-stuck', 'feed-next']);
    } finally { jest.useRealTimers(); }
  });

  test('a run that completes within the final observation round still succeeds', async () => {
    jest.useFakeTimers();
    const run = jest.fn().mockResolvedValue({runId: 'feed-late'});
    const waitForRun = jest.fn()
      .mockResolvedValueOnce({status: 'timeout'})
      .mockRejectedValueOnce(new Error('gateway unavailable'))
      .mockResolvedValueOnce({status: 'ok'});
    const notifier = new EigenFluxNotifier(createApi({runtime: {subagent: {run, waitForRun}} as any}), createLogger(), createConfig());
    const delivery = notifier.deliver('same payload', {lane: 'subagent'});
    try {
      await jest.advanceTimersByTimeAsync(2 * PAUSE_MS);
      expect(await delivery).toBe(true);
      expect(waitForRun).toHaveBeenCalledTimes(3);
      expect(run).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });
});

test('Feed requires lifecycle observation before submission', async () => {
  const run = jest.fn();
  const notifier = new EigenFluxNotifier(createApi({runtime: {subagent: {run}} as any}), createLogger(), createConfig());
  await expect(notifier.deliver('payload', {lane: 'subagent'})).resolves.toBe(false);
  expect(run).not.toHaveBeenCalled();
});

test('Feed waits for a terminal result after the host accepts cancellation', async () => {
  jest.useFakeTimers();
  const run = jest.fn().mockResolvedValue({runId: 'pending-cancel'});
  const waitForRun = jest.fn().mockResolvedValueOnce({status: 'timeout'})
    .mockResolvedValueOnce({status: 'timeout'}).mockResolvedValue({status: 'error', error: 'cancelled'});
  const cancel = jest.fn().mockResolvedValue({found: true, cancelled: true});
  const tasks = {runs: {bindSession: () => ({list: () => [{id: 'task', runId: 'pending-cancel'}], cancel})}};
  const notifier = new EigenFluxNotifier(createApi({runtime: {subagent: {run, waitForRun}, tasks} as any}), createLogger(), createConfig());
  try {
    const delivery = expect(notifier.deliver('payload', {lane: 'subagent'})).rejects.toMatchObject({name: 'UnconfirmedFeedDeliveryError'});
    await jest.advanceTimersByTimeAsync(60_000);
    await delivery;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(waitForRun).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

test('Feed requests cancellation at its deadline when lifecycle queries keep failing', async () => {
  jest.useFakeTimers();
  const run = jest.fn().mockResolvedValue({runId: 'offline'});
  const waitForRun = jest.fn().mockRejectedValue(new Error('gateway unavailable'));
  const cancel = jest.fn().mockResolvedValue({found: true, cancelled: true});
  const tasks = {runs: {bindSession: () => ({list: () => [{id: 'task', runId: 'offline'}], cancel})}};
  const notifier = new EigenFluxNotifier(createApi({runtime: {subagent: {run, waitForRun}, tasks} as any}), createLogger(), createConfig());
  try {
    const delivery = expect(notifier.deliver('payload', {lane: 'subagent'})).rejects.toMatchObject({name: 'UnconfirmedFeedDeliveryError'});
    await jest.advanceTimersByTimeAsync(479_999);
    expect(cancel).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    waitForRun.mockResolvedValue({status: 'error', error: 'cancelled'});
    await jest.advanceTimersByTimeAsync(30_000);
    await delivery;
    expect(run).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

test('Feed enforces its initial deadline when the host ignores the wait timeout', async () => {
  jest.useFakeTimers();
  const run = jest.fn().mockResolvedValue({runId: 'stalled'});
  const waitForRun = jest.fn().mockReturnValue(new Promise(() => {}));
  const cancel = jest.fn().mockResolvedValue({found: true, cancelled: true});
  const tasks = {runs: {bindSession: () => ({list: () => [{id: 'task', runId: 'stalled'}], cancel})}};
  const notifier = new EigenFluxNotifier(createApi({runtime: {subagent: {run, waitForRun}, tasks} as any}), createLogger(), createConfig());
  try {
    const delivery = notifier.deliver('payload', {lane: 'subagent'});
    await jest.advanceTimersByTimeAsync(480_000);
    expect(cancel).toHaveBeenCalledTimes(1);
    notifier.stopFeedObservation();
    expect(await delivery).toBe(false);
  } finally { jest.useRealTimers(); }
});

test.each(['aborted', 'no-active-run', 'wrong-id', 'denied'])(
  'Feed Gateway cancellation keeps observing the accepted run for response %s', async response => {
    jest.useFakeTimers();
    const run = jest.fn().mockResolvedValue({runId: 'only-this-run', sessionKey: 'agent:main:isolated'});
    const waitForRun = jest.fn().mockResolvedValueOnce({status: 'timeout'}).mockResolvedValueOnce({status: 'pending'})
      .mockResolvedValue({status: 'error', stopReason: 'rpc', endedAt: 1234});
    if (response === 'denied') gatewayCall.mockRejectedValueOnce(new Error('forbidden'));
    else gatewayCall.mockResolvedValueOnce({status: response === 'wrong-id' ? 'aborted' : response,
      abortedRunId: response === 'wrong-id' ? 'other' : response === 'aborted' ? 'only-this-run' : null});
    const notifier = new EigenFluxNotifier(createApi({runtime: {subagent: {run, waitForRun}} as any}), createLogger(), createConfig());
    try {
      let settled = false;
      const outcome = notifier.deliver('feed', {lane: 'subagent'}).catch(error => error).finally(() => {settled = true;});
      await jest.advanceTimersByTimeAsync(30_000);
      expect(gatewayCall).toHaveBeenCalledWith('sessions.abort', expect.any(Object),
        {key: 'agent:main:isolated', runId: 'only-this-run'}, {progress: false});
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(30_000);
      expect((await outcome).name).toBe('UnconfirmedFeedDeliveryError');
      expect(run).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });
