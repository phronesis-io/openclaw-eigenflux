import type {OpenClawPluginApi} from 'openclaw/plugin-sdk';
import {EigenFluxNotifier} from './notifier';
import {Logger} from './logger';
import {FeedPushScheduler, UnconfirmedFeedDeliveryError} from './feed-push-scheduler';

jest.mock('openclaw/plugin-sdk/session-store-runtime', () => ({}));
const gatewayCall = jest.fn();
jest.mock('openclaw/plugin-sdk/gateway-runtime', () => ({callGatewayFromCli: gatewayCall}));

function setup() {
  const run = jest.fn(async ({message}: {message: string}) => ({runId: message}));
  const waitForRun = jest.fn(async ({runId}: {runId: string}) => {
    if (runId === 'feed') throw new Error('completion expired');
    return {status: 'ok'};
  });
  const list = jest.fn< {id: string; runId: string; status: string}[], []>().mockReturnValue([]);
  const cancel = jest.fn();
  const runtime = {subagent: {run, waitForRun}, tasks: {runs: {bindSession: () => ({list, cancel})}}};
  const logger = new Logger({info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn()});
  return {run, list, cancel, waitForRun, logger, notifier: new EigenFluxNotifier({runtime, config: {}} as unknown as OpenClawPluginApi, logger,
    {serverName: 'test', sessionKey: 'agent:main:main', agentId: 'main', openclawCliBin: 'openclaw'})};
}

beforeEach(() => { jest.useFakeTimers(); gatewayCall.mockReset(); });
afterEach(() => jest.useRealTimers());

test('a retained terminal task for the same run unblocks a queued PM after the lifecycle result expires', async () => {
  const {notifier, run, list} = setup();
  const feed = notifier.deliver('feed', {lane: 'subagent', persistentSessionKey: 'agent:main:feed', silent: true});
  await jest.advanceTimersByTimeAsync(0);
  const pm = notifier.deliver('pm', {persistentSessionKey: 'agent:main:pm', silent: true});
  list.mockReturnValue([{id: 'other-task', runId: 'other', status: 'succeeded'}]);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(run).toHaveBeenCalledTimes(1);
  list.mockReturnValue([{id: 'feed-task', runId: 'feed', status: 'succeeded'}]);
  await jest.advanceTimersByTimeAsync(30_000);
  await expect(feed).resolves.toBe(true);
  await expect(pm).resolves.toBe(true);
  expect(run).toHaveBeenCalledTimes(2);
});

test('operator recovery is scoped to a held run, rejects a live task and drops its payload after confirmation', async () => {
  const {notifier, run, list} = setup();
  const outcome = notifier.deliver('feed', {lane: 'subagent', persistentSessionKey: 'agent:main:feed', silent: true})
    .catch(error => error);
  await jest.advanceTimersByTimeAsync(0);
  const pm = notifier.deliver('pm', {persistentSessionKey: 'agent:main:pm', silent: true});
  expect(notifier.recoverFeedRun('other')).toMatch(/No unconfirmed/);
  list.mockReturnValue([{id: 'task', runId: 'feed', status: 'running'}]);
  expect(notifier.recoverFeedRun('feed')).toMatch(/still reports/);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(run).toHaveBeenCalledTimes(1);
  list.mockReturnValue([]);
  expect(notifier.recoverFeedRun('feed')).toMatch(/Releasing delivery capacity/);
  await expect(outcome).resolves.toBeInstanceOf(UnconfirmedFeedDeliveryError);
  await expect(pm).resolves.toBe(true);
  expect(notifier.recoverFeedRun('feed')).toMatch(/No unconfirmed/);
});

test('an unresponsive cancel operation can be released after the owner verifies the run stopped', async () => {
  const {notifier, list, cancel, waitForRun} = setup();
  list.mockReturnValue([{id: 'task', runId: 'feed', status: 'running'}]);
  waitForRun.mockResolvedValueOnce({status: 'timeout'});
  cancel.mockReturnValue(new Promise(() => {}));
  const outcome = notifier.deliver('feed', {lane: 'subagent', persistentSessionKey: 'agent:main:feed', silent: true})
    .catch(error => error);
  await jest.advanceTimersByTimeAsync(0);
  expect(cancel).toHaveBeenCalledTimes(1);
  list.mockReturnValue([]);
  expect(notifier.recoverFeedRun('feed')).toMatch(/Releasing delivery capacity/);
  await expect(outcome).resolves.toBeInstanceOf(UnconfirmedFeedDeliveryError);
});

test('a terminal task releases capacity even while the gateway wait remains pending', async () => {
  const {notifier, list, waitForRun} = setup();
  waitForRun.mockImplementation(() => new Promise(() => {}));
  const feed = notifier.deliver('feed', {lane: 'subagent', persistentSessionKey: 'agent:main:feed', silent: true});
  await jest.advanceTimersByTimeAsync(520_000);
  expect(waitForRun).toHaveBeenCalledTimes(2);
  list.mockReturnValue([{id: 'task', runId: 'feed', status: 'succeeded'}]);
  await jest.advanceTimersByTimeAsync(30_000);
  await expect(feed).resolves.toBe(true);
  expect(waitForRun).toHaveBeenCalledTimes(2);
});

test('a late completion from the original gateway wait still resolves the held run', async () => {
  const {notifier, waitForRun} = setup();
  let complete!: (result: {status: string}) => void;
  waitForRun.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
    .mockImplementation(() => new Promise(() => {}));
  const feed = notifier.deliver('feed', {lane: 'subagent', persistentSessionKey: 'agent:main:feed', silent: true});
  await jest.advanceTimersByTimeAsync(520_000);
  expect(waitForRun).toHaveBeenCalledTimes(2);
  complete({status: 'ok'});
  await expect(feed).resolves.toBe(true);
});

describe('Feed cancellation through the delivery scheduler', () => {
  const sessionKey = 'agent:main:feed';
  const running = {id: 'task', runId: 'feed', status: 'running'};
  function setupScheduler() {
    const host = setup();
    const scheduler = new FeedPushScheduler({
      isBusy: async () => false,
      pushNow: async prompt => {
        const delivered = await host.notifier.deliver(prompt, {lane: 'subagent', persistentSessionKey: sessionKey, silent: true});
        if (!delivered) throw new Error('Feed delivery was not accepted');
      },
      serverName: 'test',
      logger: host.logger,
    });
    return {...host, scheduler};
  }

  test('a cancelled task releases the waiting PM without retrying Feed when lifecycle observation stalls', async () => {
    const {run, list, waitForRun, notifier, scheduler} = setupScheduler();
    waitForRun.mockRejectedValueOnce(new Error('gateway unavailable'))
      .mockImplementation(({runId}) => runId === 'feed' ? new Promise(() => {}) : Promise.resolve({status: 'ok'}));
    scheduler.schedule('feed');
    await jest.advanceTimersByTimeAsync(0);
    const pm = notifier.deliver('pm', {persistentSessionKey: 'agent:main:pm', silent: true});
    list.mockReturnValue([{...running, runId: 'other', status: 'cancelled'}]);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(run).toHaveBeenCalledTimes(1);
    list.mockReturnValue([{...running, status: 'cancelled'}]);
    await jest.advanceTimersByTimeAsync(90_000);
    expect(scheduler.hasPending()).toBe(false);
    await expect(pm).resolves.toBe(true);
    expect(run.mock.calls.map(([params]) => params.message)).toEqual(['feed', 'pm']);
  });

  test.each(['lifecycle error', 'failed task'])('does not resubmit after SDK cancellation followed by %s', async source => {
    const {run, list, cancel, waitForRun, scheduler} = setupScheduler();
    list.mockReturnValue([running]);
    cancel.mockResolvedValue({found: true, cancelled: true});
    waitForRun.mockResolvedValueOnce({status: 'timeout'}).mockResolvedValue({status: 'error'});
    scheduler.schedule('feed');
    await jest.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    if (source === 'failed task') {
      list.mockReturnValue([{...running, status: 'failed'}]);
      waitForRun.mockImplementation(() => new Promise(() => {}));
    }
    await jest.advanceTimersByTimeAsync(90_000);
    expect(scheduler.hasPending()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  test('a failure reported while SDK cancellation is pending does not resubmit the payload', async () => {
    const {run, list, cancel, waitForRun, scheduler} = setupScheduler();
    list.mockReturnValue([running]);
    cancel.mockReturnValue(new Promise(() => {}));
    waitForRun.mockResolvedValueOnce({status: 'timeout'});
    scheduler.schedule('feed');
    await jest.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    list.mockReturnValue([{...running, status: 'failed'}]);
    await jest.advanceTimersByTimeAsync(90_000);
    expect(scheduler.hasPending()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  test.each(['missing task', 'task disappeared during cancel'])('uses a run-scoped Gateway abort for %s', async reason => {
    const {run, list, cancel, waitForRun, scheduler} = setupScheduler();
    list.mockReturnValue(reason === 'missing task' ? [] : [running]);
    cancel.mockResolvedValue({found: false, cancelled: false});
    gatewayCall.mockResolvedValue({status: 'aborted', abortedRunId: 'feed'});
    waitForRun.mockResolvedValueOnce({status: 'timeout'}).mockResolvedValue({status: 'error'});
    scheduler.schedule('feed');
    await jest.advanceTimersByTimeAsync(90_000);
    expect(cancel).toHaveBeenCalledTimes(reason === 'missing task' ? 0 : 1);
    expect(gatewayCall).toHaveBeenCalledTimes(1);
    expect(gatewayCall).toHaveBeenCalledWith('sessions.abort', expect.any(Object), {key: sessionKey, runId: 'feed'}, expect.any(Object));
    expect(scheduler.hasPending()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('an SDK authorization denial does not trigger a Gateway abort', async () => {
    const {run, list, cancel, waitForRun, scheduler} = setupScheduler();
    list.mockReturnValue([running]);
    cancel.mockRejectedValue(new Error('permission denied'));
    waitForRun.mockResolvedValueOnce({status: 'timeout'}).mockResolvedValue({status: 'ok'});
    scheduler.schedule('feed');
    await jest.advanceTimersByTimeAsync(90_000);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(gatewayCall).not.toHaveBeenCalled();
    expect(scheduler.hasPending()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('ordinary failure before cancellation is eligible for one scheduler retry', async () => {
    const {run, cancel, waitForRun, scheduler} = setupScheduler();
    waitForRun.mockResolvedValueOnce({status: 'error'}).mockResolvedValueOnce({status: 'ok'});
    scheduler.schedule('feed');
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.hasPending()).toBe(true);
    await jest.advanceTimersByTimeAsync(90_000);
    expect(scheduler.hasPending()).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
    expect(gatewayCall).not.toHaveBeenCalled();
  });
});
