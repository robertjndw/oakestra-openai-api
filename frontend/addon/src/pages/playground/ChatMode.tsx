import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  Kbd,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  Textarea,
} from '@oakestra/ui';
import {
  ArrowUpIcon,
  BrainIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareIcon,
} from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';

import { useClient, useRefreshMe } from '../../api';
import { readChatResponse, readChatStream, splitThinking } from '../../chat-stream';
import {
  Bubble,
  BubbleContent,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
  Message,
  MessageContent,
  MessageFooter,
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '../../components/chat';
import { curlCommand, formatCount, formatMs, formatTps } from '../../lib';
import type { ChatMessage, ChatRequest, ChatUsage } from '../../types';
import { describeError, ModelPicker, pickModel, useModelChoices } from './shared';

interface Turn extends ChatMessage {
  id: number;
  /** What an assistant turn thought before answering; never sent back to the model. */
  reasoning?: string;
  /** From sending until the answer started, once it has. */
  thinkingMs?: number;
  /** Set on assistant turns once they finish. */
  stats?: {
    model: string;
    ms: number;
    firstTokenMs?: number;
    usage?: ChatUsage;
    finishReason?: string;
  };
  error?: string;
  stopped?: boolean;
}

interface Options {
  model: string;
  system: string;
  temperature: string;
  maxTokens: string;
  stream: boolean;
  /** Off asks a model with a thinking mode (Qwen3 and others) to answer directly. */
  thinking: boolean;
}

type SetOption = <K extends keyof Options>(key: K, value: Options[K]) => void;

const SUGGESTIONS = [
  'Say hello in three languages.',
  'Explain in two sentences what an edge orchestrator does.',
  'Write a haiku about GPUs.',
];

function buildRequest(opts: Options, history: ChatMessage[]): ChatRequest {
  const messages: ChatMessage[] = opts.system.trim()
    ? [{ role: 'system', content: opts.system.trim() }, ...history]
    : history;
  const req: ChatRequest = { model: opts.model, messages, stream: opts.stream };
  const temperature = Number.parseFloat(opts.temperature);
  if (opts.temperature.trim() && Number.isFinite(temperature)) req.temperature = temperature;
  const maxTokens = Number.parseInt(opts.maxTokens, 10);
  if (opts.maxTokens.trim() && maxTokens > 0) req.max_tokens = maxTokens;
  if (opts.stream) req.stream_options = { include_usage: true };
  // Templates without the variable ignore it, so it is safe to send to any model.
  if (!opts.thinking) req.chat_template_kwargs = { enable_thinking: false };
  return req;
}

/** The same request against the public endpoint, for reproducing it outside the dashboard. */
export const chatCurl = (publicUrl: string, req: ChatRequest): string =>
  curlCommand(publicUrl, JSON.stringify(req, null, 2));

/** A finished reply with nothing to send back to the model; one still on its way is not. */
const isUnanswered = (turn: Turn | undefined): boolean =>
  turn?.role === 'assistant' &&
  (!!turn.error || (!turn.content && (!!turn.stats || !!turn.stopped)));

function formatStats(stats: NonNullable<Turn['stats']>): string {
  const parts = [formatMs(stats.ms)];
  if (stats.firstTokenMs !== undefined) {
    parts.push(`first token ${formatMs(stats.firstTokenMs)}`);
  }
  if (stats.usage) {
    parts.push(`${formatCount(stats.usage.completion_tokens)} tokens`);
    if (stats.ms > 0) {
      parts.push(formatTps((stats.usage.completion_tokens * 1000) / stats.ms));
    }
  }
  return parts.join(' · ');
}

// Memoised so a streaming reply does not re-render the turns before it.
const UserTurn = memo(function UserTurn({ turn }: { turn: Turn }) {
  return (
    <Message align="end">
      <MessageContent>
        <Bubble variant="muted" align="end">
          <BubbleContent className="oakai:whitespace-pre-wrap">{turn.content}</BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
});

/**
 * The model's thinking as a trace line. It stays open while the model thinks, so the reasoning
 * can be watched as it streams, and folds away once the answer starts; a click overrides both.
 */
function ThinkingTrace({ turn, thinking }: { turn: Turn; thinking: boolean }) {
  const [userOpen, setUserOpen] = useState<boolean>();
  return (
    <Trace>
      <TraceCollapsible open={userOpen ?? thinking} onOpenChange={setUserOpen}>
        <TraceCollapsibleTrigger>
          <TraceLine status={thinking ? 'running' : undefined}>
            <TraceIcon>
              <BrainIcon />
            </TraceIcon>
            <TraceTitle>{thinking ? 'Thinking' : 'Thought'}</TraceTitle>
            {!thinking && turn.thinkingMs !== undefined ? (
              <TraceDescription>{formatMs(turn.thinkingMs)}</TraceDescription>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent
          data-testid="assistant-reasoning"
          className="oakai:text-sm oakai:whitespace-pre-wrap"
        >
          {turn.reasoning}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

const AssistantTurn = memo(function AssistantTurn({ turn, running }: { turn: Turn; running: boolean }) {
  const waiting = running && !turn.content && !turn.reasoning;
  return (
    <Message>
      <MessageContent>
        {turn.reasoning ? (
          <ThinkingTrace turn={turn} thinking={running && !turn.content} />
        ) : null}
        {turn.content || waiting ? (
          <Bubble variant="ghost">
            <BubbleContent data-testid="assistant-message" className="oakai:whitespace-pre-wrap">
              {waiting ? (
                // The default highlight is the text color at low alpha, which is hard to see on
                // normal text. Muted text with a foreground highlight shows up in both themes.
                <span className="oakai:text-muted-foreground oakai:motion-safe:animate-pulse">
                  Thinking...
                </span>
              ) : (
                turn.content
              )}
            </BubbleContent>
          </Bubble>
        ) : null}
        {turn.error ? (
          <Bubble variant="destructive">
            <BubbleContent role="alert">{turn.error}</BubbleContent>
          </Bubble>
        ) : null}
        {turn.stats || turn.stopped ? (
          <MessageFooter className="oakai:gap-2">
            {turn.stats ? (
              <>
                <Badge variant="outline">{turn.stats.model}</Badge>
                <span>{formatStats(turn.stats)}</span>
                {turn.stats.finishReason === 'length' ? (
                  <span>Stopped at the token limit</span>
                ) : null}
              </>
            ) : (
              <span>Stopped</span>
            )}
            {turn.content ? (
              <CopyButton value={turn.content} label="Copy reply" size="icon-xs" />
            ) : null}
          </MessageFooter>
        ) : null}
      </MessageContent>
    </Message>
  );
});

function ParametersPopover({ opts, set }: { opts: Options; set: SetOption }) {
  const changed = [
    opts.system.trim() !== '',
    opts.temperature.trim() !== '',
    opts.maxTokens.trim() !== '',
    !opts.stream,
    !opts.thinking,
  ].filter(Boolean).length;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <InputGroupButton size="sm">
          <SlidersHorizontalIcon aria-hidden />
          Parameters
          {changed > 0 ? (
            <Badge variant="secondary" className="oakai:px-1.5">
              {changed}
            </Badge>
          ) : null}
        </InputGroupButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="oakai:w-80">
        <FieldGroup className="oakai:gap-4">
          <Field>
            <FieldLabel htmlFor="pg-system">System prompt</FieldLabel>
            <Textarea
              id="pg-system"
              value={opts.system}
              onChange={(event) => set('system', event.target.value)}
              placeholder="You are a helpful assistant."
              rows={3}
              className="oakai:max-h-40"
            />
          </Field>
          <div className="oakai:grid oakai:grid-cols-2 oakai:gap-3">
            <Field>
              <FieldLabel htmlFor="pg-temperature">Temperature</FieldLabel>
              <Input
                id="pg-temperature"
                type="number"
                inputMode="decimal"
                min={0}
                max={2}
                step={0.1}
                placeholder="Default"
                value={opts.temperature}
                onChange={(event) => set('temperature', event.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="pg-max-tokens">Max tokens</FieldLabel>
              <Input
                id="pg-max-tokens"
                type="number"
                inputMode="numeric"
                min={1}
                placeholder="Default"
                value={opts.maxTokens}
                onChange={(event) => set('maxTokens', event.target.value)}
              />
            </Field>
          </div>
          <Field orientation="horizontal">
            <Switch
              id="pg-stream"
              checked={opts.stream}
              onCheckedChange={(checked) => set('stream', checked)}
            />
            <FieldLabel htmlFor="pg-stream">Stream the answer</FieldLabel>
          </Field>
          <Field orientation="horizontal">
            <Switch
              id="pg-thinking"
              checked={opts.thinking}
              onCheckedChange={(checked) => set('thinking', checked)}
              aria-describedby="pg-thinking-hint"
            />
            <FieldLabel htmlFor="pg-thinking">Think before answering</FieldLabel>
          </Field>
          <FieldDescription id="pg-thinking-hint" className="oakai:-mt-2">
            For models with a thinking mode, such as Qwen3. Off answers faster; models without
            one ignore it.
          </FieldDescription>
          <FieldDescription>Empty fields keep the engine's defaults.</FieldDescription>
        </FieldGroup>
      </PopoverContent>
    </Popover>
  );
}

function Welcome({ onPick }: { onPick: (text: string) => void }) {
  return (
    <EmptyState
      icon={<SparklesIcon />}
      title="Try a model"
      description="Replies come through the gateway, the same way an API client gets them."
      className="oakai:flex-1"
      actions={
        <div className="oakai:flex oakai:max-w-xl oakai:flex-wrap oakai:justify-center oakai:gap-2">
          {SUGGESTIONS.map((text) => (
            <Button
              key={text}
              variant="outline"
              size="sm"
              className="oakai:h-auto oakai:max-w-full oakai:rounded-full oakai:py-1.5 oakai:whitespace-normal"
              onClick={() => onPick(text)}
            >
              {text}
            </Button>
          ))}
        </div>
      }
    />
  );
}

/**
 * The chat's state and actions. The playground holds it above both modes, so switching to the
 * decision form and back keeps the transcript and a reply that is still streaming.
 */
export function useChatSession() {
  const refreshMe = useRefreshMe();
  const client = useClient();
  const models = useModelChoices('chat');
  const [opts, setOpts] = useState<Options>({
    model: '',
    system: '',
    temperature: '',
    maxTokens: '',
    stream: true,
    thinking: true,
  });
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const nextId = useRef(0);

  const model = pickModel(models.choices, opts.model);
  const set: SetOption = (key, value) => setOpts((current) => ({ ...current, [key]: value }));

  useEffect(() => () => abort.current?.abort(), []);

  // A prompt whose reply failed or stayed empty goes with it: many chat templates reject two user
  // messages in a row.
  const history = (list: Turn[]): ChatMessage[] =>
    list
      .filter((t, i) => t.content && !isUnanswered(t) && !isUnanswered(list[i + 1]))
      .map(({ role, content }) => ({ role, content }));
  const preview = buildRequest({ ...opts, model: model || 'auto' }, [
    ...history(turns),
    ...(draft.trim() ? [{ role: 'user' as const, content: draft.trim() }] : []),
  ]);

  function update(id: number, change: (turn: Turn) => Partial<Turn>) {
    setTurns((list) => list.map((t) => (t.id === id ? { ...t, ...change(t) } : t)));
  }

  async function send(text: string) {
    if (!text || !model || busy) return;
    const user: Turn = { id: nextId.current++, role: 'user', content: text };
    const reply: Turn = { id: nextId.current++, role: 'assistant', content: '' };
    const req = buildRequest({ ...opts, model }, [...history(turns), { role: 'user', content: text }]);
    setTurns((list) => [...list, user, reply]);
    setDraft('');
    setBusy(true);

    const controller = new AbortController();
    abort.current = controller;
    const start = performance.now();
    let firstTokenMs: number | undefined;
    let thinkingMs: number | undefined;
    let usage: ChatUsage | undefined;
    let finishReason: string | undefined;
    // An engine with a reasoning parser sends thinking in its own field; without one it arrives
    // inside the text and is split out of the whole text so far, since a tag can span chunks.
    let parsed = '';
    let raw = '';
    const show = () => {
      const view = parsed ? { reasoning: parsed, content: raw } : splitThinking(raw);
      if (view.reasoning && view.content && thinkingMs === undefined) {
        thinkingMs = performance.now() - start;
      }
      update(reply.id, () => ({ content: view.content, reasoning: view.reasoning || undefined }));
    };
    try {
      const response = await client.chat(req, controller.signal);
      let routed = model;
      if (req.stream && response.body) {
        for await (const chunk of readChatStream(response.body)) {
          if (chunk.usage) usage = chunk.usage;
          if (chunk.model) routed = chunk.model;
          if (chunk.finishReason) finishReason = chunk.finishReason;
          if (!chunk.content && !chunk.reasoning) continue;
          firstTokenMs ??= performance.now() - start;
          parsed += chunk.reasoning ?? '';
          raw += chunk.content ?? '';
          show();
        }
      } else {
        const result = await readChatResponse(response);
        usage = result.usage;
        finishReason = result.finishReason;
        if (result.model) routed = result.model;
        parsed = result.reasoning ?? '';
        raw = result.content ?? '';
        show();
      }
      const ms = performance.now() - start;
      // A reply that ran out of tokens while thinking has thought for all of its time.
      thinkingMs ??= ms;
      update(reply.id, (t) => ({
        stats: { model: routed, ms, firstTokenMs, usage, finishReason },
        thinkingMs: t.reasoning ? thinkingMs : undefined,
      }));
    } catch (err) {
      update(reply.id, () =>
        controller.signal.aborted
          ? { stopped: true }
          : { error: describeError(err) },
      );
    } finally {
      if (abort.current === controller) abort.current = null;
      setBusy(false);
      void refreshMe();
    }
  }

  function clear() {
    abort.current?.abort();
    setTurns([]);
  }

  return {
    models,
    opts,
    set,
    model,
    turns,
    draft,
    setDraft,
    busy,
    preview,
    send: (text: string) => void send(text),
    stop: () => abort.current?.abort(),
    clear,
  };
}

export type ChatSession = ReturnType<typeof useChatSession>;

export function ChatMode({ session }: { session: ChatSession }) {
  const { opts, set, model, turns, draft, setDraft, busy, send } = session;
  const choices = session.models.choices;
  return (
    <section
      aria-label="Conversation"
      className="oakai:flex oakai:min-h-96 oakai:flex-1 oakai:flex-col oakai:overflow-hidden oakai:rounded-lg oakai:border oakai:bg-card"
    >
      {turns.length === 0 ? (
        // Scrolls on short screens, so the composer below always stays whole.
        <div className="oakai:flex oakai:min-h-0 oakai:flex-1 oakai:flex-col oakai:overflow-y-auto">
          <Welcome onPick={send} />
        </div>
      ) : (
        <MessageScrollerProvider autoScroll>
          <MessageScroller className="oakai:flex-1">
            <MessageScrollerViewport>
              <MessageScrollerContent className="oakai:mx-auto oakai:w-full oakai:max-w-3xl oakai:gap-6 oakai:px-4 oakai:py-6">
                {turns.map((turn, i) => (
                  <MessageScrollerItem
                    key={turn.id}
                    messageId={String(turn.id)}
                    scrollAnchor={turn.role === 'user'}
                  >
                    {turn.role === 'user' ? (
                      <UserTurn turn={turn} />
                    ) : (
                      <AssistantTurn turn={turn} running={busy && i === turns.length - 1} />
                    )}
                  </MessageScrollerItem>
                ))}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton />
          </MessageScroller>
        </MessageScrollerProvider>
      )}

      <form
        className="oakai:mx-auto oakai:flex oakai:w-full oakai:max-w-3xl oakai:shrink-0 oakai:flex-col oakai:gap-2 oakai:px-4 oakai:pb-4"
        onSubmit={(event) => {
          event.preventDefault();
          send(draft.trim());
        }}
      >
        <InputGroup className="oakai:bg-background">
          <InputGroupTextarea
            aria-label="Message"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // Enter sends, Shift+Enter adds a newline. While an IME is composing, Enter
              // confirms the composition and must not send.
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send(draft.trim());
              }
            }}
            placeholder="Send a message"
            className="oakai:max-h-48 oakai:min-h-14"
            // The composer is what this tab is for, and it opens on a user's own action.
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
          />
          <InputGroupAddon align="block-end">
            <ModelPicker choices={choices} model={model} onChange={(m) => set('model', m)} />
            <ParametersPopover opts={opts} set={set} />
            {busy ? (
              <InputGroupButton
                variant="default"
                size="icon-sm"
                className="oakai:ml-auto oakai:rounded-full"
                aria-label="Stop"
                onClick={session.stop}
              >
                <SquareIcon aria-hidden className="oakai:fill-current" />
              </InputGroupButton>
            ) : (
              <InputGroupButton
                type="submit"
                variant="default"
                size="icon-sm"
                className="oakai:ml-auto oakai:rounded-full"
                aria-label="Send"
                disabled={!draft.trim() || !model}
              >
                <ArrowUpIcon aria-hidden />
              </InputGroupButton>
            )}
          </InputGroupAddon>
        </InputGroup>
        <p className="oakai:text-center oakai:text-xs oakai:text-muted-foreground">
          <Kbd>Enter</Kbd> to send, <Kbd>Shift</Kbd> + <Kbd>Enter</Kbd> for a new line
        </p>
      </form>
    </section>
  );
}
