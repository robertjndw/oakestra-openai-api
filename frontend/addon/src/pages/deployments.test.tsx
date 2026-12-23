import { createFakeBackend, json, renderInHost, type FakeRouteHandler, type FakeRoutes } from '@oakestra/dashboard-sdk/testing';
import { PageChromeProvider, TooltipProvider } from '@oakestra/ui';
import { useQueryClient } from '@tanstack/react-query';
import { act, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ADDON_ID } from 'virtual:oakestra-addon';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { adminMe, deployment, model, node } from '../../test/backend';
import type { Deployment, Node } from '../types';
import { Canvas } from './Canvas';
import { DeploymentsPage } from './DeploymentsPage';

const routes = (deployments: Deployment[], nodes: Node[] = [node()]): FakeRoutes => ({
  'GET /v1/me': () => adminMe,
  'GET /v1/nodes': () => ({ nodes, warnings: [], drains: [] }),
  'GET /v1/deployments': () => ({ deployments }),
  'GET /v1/models': () => ({ models: [model] }),
});

const failure = (message: string) => json({ error: { code: 'internal', message } }, { status: 500 });

const render = (ui: React.ReactElement, fakeRoutes: FakeRoutes) => {
  const backend = createFakeBackend(fakeRoutes, { onUnmatched: 'silent' });
  renderInHost(ui, { addon: { addonId: ADDON_ID }, backend });
  return backend;
};

const takeOff = `Take ${model.name} off this node`;

afterEach(() => vi.unstubAllGlobals());

describe('a node Oakestra does not list', () => {
  const stranded: Deployment = { ...deployment, node: 'gone' };

  it('stays on the board with its deployments, which can be retried and removed', async () => {
    const backend = render(<DeploymentsPage />, {
      ...routes([stranded]),
      'DELETE /v1/deployments/d1': () => new Response(null, { status: 202 }),
    });
    const card = within(await screen.findByTestId('node-gone'));
    expect(card.getByText('Not listed')).toBeTruthy();
    expect(card.getByText('Oakestra does not list this node right now.')).toBeTruthy();
    expect(card.queryByText(/vCPU/)).toBeNull();
    expect(await card.findByRole('button', { name: `Retry ${model.name}` })).toBeTruthy();
    expect(card.queryByRole('button', { name: /Add a model/ })).toBeNull();

    const user = userEvent.setup();
    await user.click(card.getByRole('button', { name: takeOff }));
    await user.click(screen.getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(backend.calls.some((c) => c.method === 'DELETE')).toBe(true));
  });

  it('is shown even when no node is listed at all', async () => {
    render(<DeploymentsPage />, routes([stranded], []));
    expect(await screen.findByTestId('node-gone')).toBeTruthy();
    expect(screen.queryByText('No worker nodes')).toBeNull();
  });

  it('leaves the empty state for a board with nothing on it', async () => {
    render(<DeploymentsPage />, routes([], []));
    expect(await screen.findByText('No worker nodes')).toBeTruthy();
  });
});

describe('loading the board', () => {
  it.each([
    ['nodes', 'GET /v1/nodes'],
    ['models', 'GET /v1/models'],
    ['deployments', 'GET /v1/deployments'],
  ] as const)('shows an error instead of an empty board when the %s fail to load, and retries', async (what, route) => {
    const good = routes([deployment]);
    let broken = true;
    render(<DeploymentsPage />, {
      ...good,
      [route]: ((request) => (broken ? failure('boom') : good[route]?.(request))) satisfies FakeRouteHandler,
    });
    expect(await screen.findByText(`Could not load the ${what}`)).toBeTruthy();
    expect(screen.getByText('boom')).toBeTruthy();
    expect(screen.queryByTestId('node-worker-1')).toBeNull();

    broken = false;
    await userEvent.setup().click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(await screen.findByTestId('node-worker-1')).toBeTruthy();
  });

  it('keeps the board and the plan when a later refresh fails', async () => {
    let refresh: () => Promise<void> = () => Promise.resolve();
    function Refresher() {
      const client = useQueryClient();
      refresh = () => client.invalidateQueries();
      return null;
    }
    let broken = false;
    const good = routes([deployment]);
    const backend = render(
      <>
        <Refresher />
        <DeploymentsPage />
      </>,
      { ...good, 'GET /v1/nodes': (request) => (broken ? failure('boom') : good['GET /v1/nodes']?.(request)) },
    );
    const card = within(await screen.findByTestId('node-worker-1'));
    await userEvent.setup().click(await card.findByRole('button', { name: takeOff }));

    broken = true;
    const before = backend.calls.filter((c) => c.path === '/v1/nodes').length;
    await act(() => refresh());
    expect(backend.calls.filter((c) => c.path === '/v1/nodes').length).toBeGreaterThan(before);
    expect(card.getByText('To remove')).toBeTruthy();
    expect(screen.queryByText('Could not load the nodes')).toBeNull();
  });
});

it('guards the page only while changes are staged', async () => {
  const Guard = ({ when }: { when: boolean }) => <output data-testid="guard">{String(when)}</output>;
  render(
    <PageChromeProvider UnsavedChangesGuard={Guard}>
      <DeploymentsPage />
    </PageChromeProvider>,
    routes([deployment]),
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: takeOff }));
  expect(screen.getByTestId('guard').textContent).toBe('true');
  await user.click(screen.getByRole('button', { name: 'Discard' }));
  expect(screen.getByTestId('guard').textContent).toBe('false');
});

it('shows the drain a removal leaves without waiting for the next poll', async () => {
  let removed = false;
  const drain = {
    cluster: 'edge',
    node: 'worker-1',
    reference: model.reference,
    model_name: model.name,
    until: Date.now() + 20 * 60_000,
  };
  render(<DeploymentsPage />, {
    ...routes([]),
    'GET /v1/deployments': () => ({
      deployments: removed ? [] : [{ ...deployment, state: 'scheduling', phase: 'downloading', error: '' }],
    }),
    'GET /v1/nodes': () => ({ nodes: [node()], warnings: [], drains: removed ? [drain] : [] }),
    'DELETE /v1/deployments/d1': () => {
      removed = true;
      return new Response(null, { status: 202 });
    },
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: takeOff }));
  await user.click(screen.getByRole('button', { name: 'Apply changes' }));
  expect(await screen.findByText(/may still be downloading here until/)).toBeTruthy();
});

describe('the model list', () => {
  it('starts collapsed in a narrow window and opens on request', async () => {
    vi.stubGlobal('innerWidth', 390);
    render(<DeploymentsPage />, routes([]));
    const toggle = await screen.findByRole('button', { name: 'Model list' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId(`model-${model.name}`)).toBeNull();
    await userEvent.setup().click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId(`model-${model.name}`)).toBeTruthy();
  });

  it('starts open in a wide one', async () => {
    vi.stubGlobal('innerWidth', 1280);
    render(<DeploymentsPage />, routes([]));
    expect(await screen.findByTestId(`model-${model.name}`)).toBeTruthy();
  });
});

describe('Canvas', () => {
  const setup = () => {
    renderBare(
      <TooltipProvider>
        <Canvas label="Board" contentWidth={2000} contentHeight={2000}>
          <button type="button">Card</button>
        </Canvas>
      </TooltipProvider>,
    );
    const card = screen.getByRole('button', { name: 'Card' });
    return { frame: screen.getByRole('region', { name: 'Board' }), card, layer: card.parentElement as HTMLElement };
  };

  it('pans instead of scrolling when the browser reveals a focused card', () => {
    const { frame, layer } = setup();
    expect(layer.style.transform).toBe('translate(24px, 24px) scale(1)');
    frame.scrollLeft = 610;
    frame.scrollTop = 410;
    fireEvent.scroll(frame);
    expect([frame.scrollLeft, frame.scrollTop]).toEqual([0, 0]);
    expect(layer.style.transform).toBe('translate(-586px, -386px) scale(1)');
  });

  it('pans to a card left of or above the frame when it gets keyboard focus', () => {
    const { card, layer } = setup();
    card.getBoundingClientRect = () => new DOMRect(-200, -100, 50, 20);
    const matches = vi.spyOn(card, 'matches').mockReturnValue(false);
    fireEvent.focus(card);
    expect(layer.style.transform).toBe('translate(24px, 24px) scale(1)');
    matches.mockReturnValue(true);
    fireEvent.focus(card);
    expect(layer.style.transform).toBe('translate(240px, 140px) scale(1)');
  });
});
