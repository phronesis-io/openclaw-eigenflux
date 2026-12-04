import type {OpenClawPluginApi} from 'openclaw/plugin-sdk';
import {EigenFluxNotifier} from './notifier';
import {Logger} from './logger';
import {UnconfirmedFeedDeliveryError} from './feed-push-scheduler';

jest.mock('openclaw/plugin-sdk/session-store-runtime', () => ({}));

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
  return {run, list, cancel, waitForRun, notifier: new EigenFluxNotifier({runtime, config: {}} as unknown as OpenClawPluginApi, logger,
    {serverName: 'test', sessionKey: 'agent:main:main', agentId: 'main', openclawCliBin: 'openclaw'})};
}

beforeEach(() => jest.useFakeTimers());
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
