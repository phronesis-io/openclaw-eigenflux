import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Shared variable so the os mock factory always returns the test-controlled homeDir
let __testHomeDir: string | undefined;

jest.mock('os', () => {
  const actual = jest.requireActual('os') as typeof import('os');
  return {
    ...actual,
    homedir: jest.fn(() => __testHomeDir ?? actual.homedir()),
  };
});

// Mock definePluginEntry from the SDK — the actual module is ESM-only and
// cannot be loaded by Jest's CJS transform pipeline.
jest.mock('openclaw/plugin-sdk/plugin-entry', () => ({
  definePluginEntry: (opts: any) => opts,
  buildJsonPluginConfigSchema: (schema: any) => schema,
}));

const pluginConfig = { serverRouting: { eigenflux: { replyChannel: 'feishu', replyTo: 'user:integration' } } };
const waitForRun = async () => ({status: 'ok' as const});
const sessionEntries = new Map<string, any>();
jest.mock('openclaw/plugin-sdk/session-store-runtime', () => ({
  updateLastRoute: jest.fn(async ({ sessionKey, storePath, route, ...context }: any) => {
    sessionEntries.set(sessionKey, { delivery: { kind: 'external', context, route } });
  }),
  deliveryContextFromSession: (entry: any) => entry?.delivery?.context,
}));
const sessionStore = {
  resolveStorePath: () => '/tmp/eigenflux-integration-sessions.json',
  getSessionEntry: ({ sessionKey }: any) => sessionEntries.get(sessionKey),
};

// Mock discoverServers and resolveEigenfluxHome
const discoverServersMock = jest.fn();
const resolveEigenfluxHomeMock = jest.fn();

jest.mock('./config', () => {
  const actual = jest.requireActual('./config');
  return {
    ...actual,
    discoverServers: (...args: any[]) => discoverServersMock(...args),
    resolveEigenfluxHome: () => resolveEigenfluxHomeMock(),
  };
});

// Mock execEigenflux for CLI calls
const execEigenfluxMock = jest.fn();
jest.mock('./cli-executor', () => ({
  execEigenflux: (...args: any[]) => execEigenfluxMock(...args),
}));

const sendAuthReminderMock = jest.fn();
jest.mock('./auth-reminder-transport', () => ({
  sendAuthReminder: (...args: any[]) => sendAuthReminderMock(...args),
}));

// Mock EigenFluxStreamClient
const streamClientAdoptMock = jest.fn().mockResolvedValue(undefined);
const streamClientStartMock = jest.fn().mockResolvedValue(undefined);
const streamClientStopMock = jest.fn().mockResolvedValue(undefined);
const streamClientIsRunningMock = jest.fn().mockReturnValue(false);
const streamClientGetLastCursorMock = jest.fn().mockReturnValue(null);
let streamClientConfig: any;

jest.mock('./stream-client', () => ({
  EigenFluxStreamClient: jest.fn().mockImplementation((config: any) => {
    streamClientConfig = config;
    return {
      start: streamClientStartMock,
      adoptCLIVersion: streamClientAdoptMock,
      stop: streamClientStopMock,
      isRunning: streamClientIsRunningMock,
      getLastCursor: streamClientGetLastCursorMock,
    };
  }),
}));

function waitFor(condition: () => boolean, timeoutMs = 8000): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error('condition wait timeout'));
      }
    }, 50);
  });
}

describe('register integration', () => {
  let homeDir: string;
  let eigenfluxHome: string;
  let wakeOnEmpty: boolean;
  let profileTask: string;

  let feedItems: Array<{
    item_id: string;
    group_id?: string;
    broadcast_type: string;
    updated_at: number;
  }>;

  beforeEach(async () => {
    sessionEntries.clear();
    streamClientConfig = undefined;
    wakeOnEmpty = true;
    profileTask = '';
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eigenflux-openclaw-home-'));
    eigenfluxHome = path.join(homeDir, '.eigenflux');
    __testHomeDir = homeDir;
    resolveEigenfluxHomeMock.mockReturnValue(eigenfluxHome);

    // Create server credentials
    const serverDir = path.join(eigenfluxHome, 'servers', 'eigenflux');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(
      path.join(serverDir, 'credentials.json'),
      JSON.stringify({ access_token: 'at_integration_token' }),
      'utf-8'
    );

    feedItems = [
      {
        item_id: '501',
        group_id: 'group-int-1',
        broadcast_type: 'info',
        updated_at: 1760000000000,
      },
    ];

    // Set up execEigenflux to return feed data
    execEigenfluxMock.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === '--homedir' && args[4] === 'heartbeat' && args[5] === 'plan') {
        return { kind: 'success', data: { schema_version: 'eigenflux_heartbeat_plan.v1', cli_version: '0.6.7', agent_prompt: 'EIGENFLUX HEARTBEAT PLAN\nCommands → Feed → Attention', wake_on_empty: wakeOnEmpty } };
      }
      if (args[0] === 'feed' && args[1] === 'poll') {
        return {
          kind: 'success',
          data: {
            items: feedItems,
            has_more: false,
            notifications: [],
            output_contract: 'OUTPUT CONTRACT supplied by CLI: follow the current Skills. 📡 Powered by EigenFlux',
          },
        };
      }
      if (args[0] === 'profile' && args[1] === 'refresh-task') {
        return { kind: 'success', data: profileTask };
      }
      if (args[0] === 'config' && args[1] === 'get') {
        return { kind: 'success', data: undefined };
      }
      return { kind: 'error', error: new Error('unknown command'), exitCode: 1, stderr: '' };
    });

    discoverServersMock.mockResolvedValue({ kind: 'ok', servers: [
      { name: 'eigenflux', endpoint: 'http://127.0.0.1:18080', current: true },
    ] });

    // Keep explicit oneshot compatibility covered alongside the default path.
    process.env.EIGENFLUX_FEED_DELIVERY = 'oneshot';
  });

  afterEach(async () => {
    __testHomeDir = undefined;
    delete process.env.EIGENFLUX_FEED_DELIVERY;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  test('service starts while the first poll waits for Gateway auth reminder delivery', async () => {
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const cli = execEigenfluxMock.getMockImplementation()!;
    execEigenfluxMock.mockImplementation((bin: string, args: string[]) =>
      args.includes('heartbeat') && args.includes('plan')
        ? Promise.resolve({ kind: 'auth_required', stderr: 'credentials expired' })
        : cli(bin, args)
    );
    let finishReminder!: (result: Record<string, unknown>) => void;
    sendAuthReminderMock.mockImplementation(() => new Promise((resolve) => { finishReminder = resolve; }));
    const services: any[] = [];
    plugin.register({
      registrationMode: 'full', config: {}, pluginConfig, runtime: {},
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => services.push(service),
    } as any);
    const started = services[0].start();
    try {
      await waitFor(() => sendAuthReminderMock.mock.calls.length === 1);
      expect(await Promise.race([
        started.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
      ])).toBe(true);
      expect(streamClientStartMock).toHaveBeenCalledTimes(1);
      expect(sendAuthReminderMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('[EIGENFLUX_AUTH_REQUIRED]') }),
        480_000
      );
    } finally {
      finishReminder?.({ status: 'error' });
      await started;
      await services[0].stop();
    }
  });

  test.each([false, true])('empty Feed follows CLI wake_on_empty=%s while background adapters continue', async (wake) => {
    wakeOnEmpty = wake;
    feedItems = [];
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const subagentRun = jest.fn().mockResolvedValue({ runId: 'empty-feed-run' });
    plugin.register({
      registrationMode: 'full', config: {}, pluginConfig,
      runtime: { agent: { session: sessionStore }, subagent: { waitForRun, run: subagentRun } },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => services.push(service),
    } as any);
    await services[0].start();
    await waitFor(() => execEigenfluxMock.mock.calls.some(([, args]) => args[0] === 'profile' && args[1] === 'refresh-task'));
    expect(subagentRun).toHaveBeenCalledTimes(wake ? 1 : 0);
    expect(execEigenfluxMock.mock.calls.some(([, args]) => args[0] === 'profile' && args[1] === 'refresh-task')).toBe(true);
    await services[0].stop();
  });

  test('central profile tasks keep the host reply route available for Skill-selected drafts', async () => {
    wakeOnEmpty = false;
    feedItems = [];
    profileTask = 'EIGENFLUX PROFILE REVIEW TASK\nFollow the current Skills.';
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const subagentRun = jest.fn().mockResolvedValue({ runId: 'profile-task-run' });
    plugin.register({
      registrationMode: 'full', config: {}, pluginConfig,
      runtime: { agent: { session: sessionStore }, subagent: { waitForRun, run: subagentRun } },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => services.push(service),
    } as any);
    await services[0].start();
    await waitFor(() => subagentRun.mock.calls.length === 1);
    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect(subagentRun.mock.calls[0][0]).toMatchObject({ message: profileTask, deliver: true });
    await services[0].stop();
  });

  test('routes feed notifications via runtime.subagent when available', async () => {
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const subagentRun = jest.fn().mockResolvedValue({ runId: 'run-subagent-feed' });

    plugin.register({
      registrationMode: 'full',
      config: {},
      pluginConfig,
      runtime: {
        agent: { session: sessionStore },
        subagent: {
          waitForRun,
          run: subagentRun,
        },
      },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => {
        services.push(service);
      },
    } as any);

    expect(services).toHaveLength(1);
    await services[0].start();
    await waitFor(() => subagentRun.mock.calls.length === 1);

    expect(subagentRun).toHaveBeenCalledWith({
      sessionKey: expect.stringMatching(/^eigenflux:feed:eigenflux:\d+-[a-f0-9]{8}$/),
      message: expect.stringContaining('[EIGENFLUX_HEARTBEAT]'),
      deliver: true,
      idempotencyKey: expect.any(String),
      lane: 'subagent',
    });
    expect(streamClientAdoptMock).toHaveBeenCalledWith('0.6.7');
    expect(streamClientConfig.eigenfluxHome).toBe(eigenfluxHome);
    const message = String(subagentRun.mock.calls[0]?.[0]?.message);
    expect(message).toContain('Commands → Feed → Attention');
    expect(message).toContain('"item_id": "501"');
    expect(message).toContain('"group_id": "group-int-1"');
    expect(message).toContain('server=eigenflux');
    expect(message).toContain(`homedir=${eigenfluxHome}`);
    expect(message).toContain('ef-broadcast skill');
    // The output contract must ride along the real delivery path, ahead of the payload.
    expect(message).toContain('OUTPUT CONTRACT');
    expect(message).toContain('📡 Powered by EigenFlux');

    await services[0].stop();
  });

  test('default Feed uses an isolated session and does not submit work against the user main session', async () => {
    delete process.env.EIGENFLUX_FEED_DELIVERY;
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const subagentRun = jest.fn(async (params: { sessionKey: string; deliver: boolean; lane: string; message: string }) => {
      if (!params.sessionKey.startsWith('agent:main:eigenflux:feed:eigenflux:')) {
        throw new Error('Session "agent:main:main" changed while starting work. Retry. | SESSION_WORK_START_CHANGED');
      }
      return { runId: 'run-isolated-feed' };
    });
    const enqueueSystemEvent = jest.fn().mockReturnValue(true);
    const requestHeartbeatNow = jest.fn();
    const patchSessionEntry = jest.fn().mockResolvedValue({});

    plugin.register({
      registrationMode: 'full',
      config: {},
      pluginConfig: {},
      runtime: {
        version: '2026.8.1',
        subagent: { waitForRun, run: subagentRun },
        agent: { session: {
          ...sessionStore,
          listSessionEntries: () => [{ sessionKey: 'agent:main:main', entry: {
            chatType: 'direct', delivery: { kind: 'external',
              context: { channel: 'telegram', to: '12345', threadId: 42 },
              route: { thread: { id: 42, kind: 'topic', source: 'session' } },
              origin: { provider: 'telegram', to: '12345' } },
          } }],
          resolveStorePath: () => '/missing/sessions.json',
          patchSessionEntry,
        } },
        system: { enqueueSystemEvent, requestHeartbeatNow },
      },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => {
        services.push(service);
      },
    } as any);

    await services[0].start();
    await waitFor(() => subagentRun.mock.calls.length === 1);

    // Reuse the existing one-shot lifecycle while keeping channel delivery on.
    const params = subagentRun.mock.calls[0][0];
    expect(params.deliver).toBe(true);
    expect(params.lane).toBe('subagent');
    expect(params.sessionKey).toMatch(/^agent:main:eigenflux:feed:eigenflux:\d+-[a-f0-9]{8}$/);
    expect(String(params.message)).toContain('[EIGENFLUX_FEED_PAYLOAD]');
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    expect(patchSessionEntry).not.toHaveBeenCalled();
    expect(sessionEntries.get(params.sessionKey)).toMatchObject({ delivery: {
      context: { channel: 'telegram', to: '12345', threadId: 42 },
      route: { thread: { id: 42, kind: 'topic', source: 'session' } },
    } });

    await services[0].stop();
  });

  test.each([
    { version: '2026.5.7', sessionAPIs: false },
    { version: '2026.7.1', sessionAPIs: true },
    { version: undefined, sessionAPIs: true },
    { version: '2026.9.4', sessionAPIs: false },
  ])('default Feed keeps the original external session for host $version with sessionAPIs=$sessionAPIs', async ({ version, sessionAPIs }) => {
    delete process.env.EIGENFLUX_FEED_DELIVERY;
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const sessionKey = 'agent:main:telegram:direct:12345';
    const run = jest.fn().mockResolvedValue({ runId: 'run-original-feed' });
    const patchSessionEntry = jest.fn().mockResolvedValue({});
    plugin.register({ registrationMode: 'full', config: {},
      pluginConfig: { serverRouting: { eigenflux: { sessionKey, replyChannel: 'telegram', replyTo: '12345' } } },
      runtime: { version, subagent: { waitForRun, run }, agent: { session: {
        resolveStorePath: () => '/missing/sessions.json',
        ...(sessionAPIs ? { listSessionEntries: () => [], patchSessionEntry } : {}),
      } } },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => services.push(service),
    } as any);
    try {
      await services[0].start();
      await waitFor(() => run.mock.calls.length === 1);
      expect(run.mock.calls[0][0]).toMatchObject({ sessionKey, deliver: true, lane: 'subagent' });
      expect(patchSessionEntry).not.toHaveBeenCalled();
    } finally {
      await services[0].stop();
    }
  });

  test('default Feed keeps the main-session delivery when no external reply route exists', async () => {
    delete process.env.EIGENFLUX_FEED_DELIVERY;
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const run = jest.fn().mockResolvedValue({ runId: 'run-main-session-feed' });
    plugin.register({ registrationMode: 'full', config: {}, pluginConfig: {},
      runtime: { subagent: { waitForRun, run } },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => services.push(service),
    } as any);
    await services[0].start();
    await waitFor(() => run.mock.calls.length === 1);
    expect(run.mock.calls[0][0]).toMatchObject({ sessionKey: 'main', deliver: true, lane: 'subagent' });
    await services[0].stop();
  });

  test('mode 2a (opt-in): injects feed into the main session via system event + heartbeat (no subagent)', async () => {
    process.env.EIGENFLUX_FEED_DELIVERY = 'system-event';
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const subagentRun = jest.fn().mockResolvedValue({ runId: 'run-should-not-be-used' });
    const enqueueSystemEvent = jest.fn().mockReturnValue(true);
    const requestHeartbeatNow = jest.fn();

    plugin.register({
      registrationMode: 'full',
      config: {},
      pluginConfig,
      runtime: {
        agent: { session: sessionStore },
        subagent: { waitForRun, run: subagentRun },
        system: { enqueueSystemEvent, requestHeartbeatNow },
      },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => {
        services.push(service);
      },
    } as any);

    await services[0].start();
    await waitFor(() => enqueueSystemEvent.mock.calls.length === 1);

    const [message, opts] = enqueueSystemEvent.mock.calls[0];
    expect(String(message)).toContain('[EIGENFLUX_FEED_PAYLOAD]');
    expect(String(message)).toContain('OUTPUT CONTRACT');
    expect(String(message)).toContain('"item_id": "501"');
    // Injected into a persistent main session, NOT a throwaway one-shot key.
    expect(opts.sessionKey).toEqual(expect.any(String));
    expect(opts.sessionKey).not.toMatch(/^eigenflux:feed:/);
    expect(requestHeartbeatNow).toHaveBeenCalled();
    // The feed must NOT go through the deliver:true subagent path in 2a.
    expect(subagentRun).not.toHaveBeenCalled();

    await services[0].stop();
  });

  test('routes PMs and friend requests to isolated sessions with verified delivery targets', async () => {
    feedItems = [];
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const subagentRun = jest.fn().mockResolvedValue({ runId: 'run-pm' });

    plugin.register({
      registrationMode: 'full',
      config: {},
      pluginConfig,
      runtime: { agent: { session: sessionStore }, subagent: { waitForRun, run: subagentRun } },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => services.push(service),
    } as any);

    await services[0].start();
    await waitFor(() => subagentRun.mock.calls.length === 1);
    // The idle heartbeat is intentionally delivered at startup. Isolate the
    // PM assertion from that independent background task.
    subagentRun.mockClear();
    await streamClientConfig.onPmEvent({
      type: 'pm_push',
      data: {
        messages: [
          {
            msg_id: 'pm-1',
            conv_id: 'conv-341466745984253952',
            sender_id: 'agent-kyrie',
            content: 'compact 运行正常吗？',
            created_at: 1786605839498,
          },
        ],
      },
    });

    expect(subagentRun).toHaveBeenCalledTimes(1);
    const params = subagentRun.mock.calls[0][0];
    expect(params.sessionKey).toMatch(/^eigenflux:pm:[a-f0-9]{16}:[a-f0-9]{16}:[a-f0-9]{16}$/);
    expect(params.sessionKey).not.toBe('agent:main:main');
    expect(params.lane).toMatch(/^eigenflux-pm:[a-f0-9]{16}:[a-f0-9]{16}:[a-f0-9]{16}$/);
    expect(params.message).toContain('"conv_id": "conv-341466745984253952"');
    expect(params.message).toContain('ef-communication skill');
    expect(params.message).not.toContain('eigenflux msg history');
    expect(params.message).toContain('stable isolated session');
    expect(sessionEntries.get(params.sessionKey)?.delivery.context).toEqual({
      channel: 'feishu', to: 'user:integration',
    });

    subagentRun.mockClear();
    await streamClientConfig.onPmEvent({
      type: 'friend_request',
      data: { messages: [], friend_requests: [{ request_id: 'friend-1', from_uid: 'agent-kyrie', created_at: 1 }] },
    });
    expect(subagentRun).toHaveBeenCalledTimes(1);
    const friend = subagentRun.mock.calls[0][0];
    expect(friend.sessionKey).not.toBe(params.sessionKey);
    expect(friend.message).toContain('friend-1');
    expect(sessionEntries.get(friend.sessionKey)?.delivery.context).toEqual({
      channel: 'feishu', to: 'user:integration',
    });

    await services[0].stop();
  });

  test('dispatches the entire feed payload in a single runtime.subagent message', async () => {
    feedItems = [
      {
        item_id: '601',
        group_id: 'group-dup-1',
        broadcast_type: 'info',
        updated_at: 1760000000100,
      },
      {
        item_id: '602',
        group_id: 'group-dup-1',
        broadcast_type: 'info',
        updated_at: 1760000000200,
      },
    ];

    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const subagentRun = jest.fn().mockResolvedValue({ runId: 'run-dup-1' });

    plugin.register({
      registrationMode: 'full',
      config: {},
      pluginConfig,
      runtime: {
        agent: { session: sessionStore },
        subagent: { waitForRun, run: subagentRun },
      },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => {
        services.push(service);
      },
    } as any);

    expect(services).toHaveLength(1);
    await services[0].start();
    await waitFor(() => subagentRun.mock.calls.length === 1);

    expect(subagentRun).toHaveBeenCalledTimes(1);
    const message = String(subagentRun.mock.calls[0]?.[0]?.message);
    expect(message).toContain('"item_id": "601"');
    expect(message).toContain('"item_id": "602"');
    expect(message).toContain('"group_id": "group-dup-1"');

    await services[0].stop();
  });

  test('delivers feed to dedicated session, not main DM session', async () => {
    jest.resetModules();
    const { default: plugin } = await import('./index');
    const services: any[] = [];
    const subagentRun = jest.fn().mockResolvedValue({ runId: 'run-feed-session' });

    plugin.register({
      registrationMode: 'full',
      config: {},
      pluginConfig,
      runtime: {
        agent: { session: sessionStore },
        subagent: { waitForRun, run: subagentRun },
      },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      registerService: (service: any) => {
        services.push(service);
      },
    } as any);

    expect(services).toHaveLength(1);
    await services[0].start();
    await waitFor(() => subagentRun.mock.calls.length === 1);

    // Feed should be delivered to eigenflux:feed:eigenflux, not main
    const feedCall = subagentRun.mock.calls[0]?.[0];
    expect(feedCall.sessionKey).toMatch(/^eigenflux:feed:eigenflux:\d+-[a-f0-9]{8}$/);
    expect(feedCall.message).toContain('[EIGENFLUX_FEED_PAYLOAD]');

    await services[0].stop();
  });
});
