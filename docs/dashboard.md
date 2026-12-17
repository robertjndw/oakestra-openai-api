# Dashboard pages

The **Overview** page shows what is deployed, the traffic of the last 24 hours, the endpoint URL and
snippets to try it, and says what to do next until something is set up.

![Overview page of the addon](images/overview.png)

On **Placement**, drag a model onto a node (or use + on the node) and press **Apply**. A node that
cannot take the model says why. Lines from the gateway at the top show which nodes serve traffic:
solid once a deployment is ready, dashed while it starts.

Only admins create and edit models, change the placement and open Settings. Playground and API keys
are open to the users the access policy allows (see [access.md](access.md)).

## Playground

Users with access can chat with any ready model or `auto` on the Playground page, without an API
key. A Chat | Decision switch (`?mode=decision`) sends decision requests to models
that serve decisions instead. Each mode routes like its public endpoint (`/v1/chat/completions` or
`/v1/systemone`) and counts against the user's limit.
Each reply shows its time, time to first token and tokens per second, and "Copy as curl" turns the
conversation into a request for the public endpoint.

A model's thinking shows above its answer and folds away once the answer starts. It comes from the
`reasoning` (or `reasoning_content`) field of an engine with a reasoning parser, or from a
`<think>...</think>` block in the reply, and is never sent back to the model. Switching off "Think
before answering" sends `chat_template_kwargs: {"enable_thinking": false}`, which Qwen3 and other
models with a thinking mode honor.

For an answer requested with `auto`, admins get a **Why this model?** action. It asks the scheduler
(`POST /admin/v1/scheduler/explain`) about the messages that produced the answer and shows the
strategy, its steps and the order of deployments it would try. It runs when you click it, not with
every reply, and load may have changed since, so the order can differ from what happened. Other
users do not see it.

## Settings

Settings has three tabs, each with its own draft and **Save changes**: Access, Limits and Routing.

### Routing

Pick how `auto` chooses a model. The dashboard shows friendlier names than the API and
`OOA_SCHEDULER`:

| In the dashboard | Strategy |
|---|---|
| Least busy | `least-inflight` |
| Best match | `semantic` |

Custom strategies keep their registered name. Each strategy is sent only its own config when you
save: none for Least busy, and a custom strategy keeps the config it had when it stays selected.

Best match needs three things. The **Setup** list at the top shows what is still missing and updates
as you edit:

1. **Choose a classifier**: the decision model that works out topic, difficulty and priority (any
   model that serves Decisions).
2. **List the topics** (`domains` in the config): up to 26 names with a description each. The
   descriptions are the classifier's criteria. **Add common topics** fills an empty list. Each topic
   shows the ready models it goes to. If a model has a topic that is not in the list, you can add it
   with one click. The default topic is used when the classifier is unsure about a new chat and for
   models without a topic.
3. **Give models their topics**: under Good at in the model dialog.

You can skip the rest:

- **Rules**: start from a ready-made one or an empty one. Each reads as a sentence, such as "If the
  prompt is over 8,000 tokens, prefer fast models"; open it to edit. A rule applies when all its
  conditions hold (prompt length, tools, words in the message, hints from the client) and then
  prefers the models whose labels match. Earlier rules weigh more. If no ready model has the labels,
  the rule says so.
- **Fine-tuning**: sliders for the number of requests at which a deployment counts as busy
  (`max_inflight`, 8), the certainty the classifier needs for a new chat (`min_probability`, 50%)
  and to change a running one (`switch_probability`, 80%), how long to wait for it
  (`classify_timeout_ms`, 1 s) and how much text it reads (`classify_chars`, 2000). The API also
  accepts values between the steps. They are kept until you move the slider.

The design is in [semantic-routing.md](semantic-routing.md).

## Usage

The Usage page shows requests, tokens, error rate, time to first token and output speed for the
last 24 hours, 7 days or 30 days, per source (API keys or Playground), API key, model, node or
(admins only) user. Output speed is completion tokens over total request time, so it includes
prompt processing. Users who are not admins only see their own requests.

How requests are recorded and tokens counted is in [api.md](api.md#usage-records).
