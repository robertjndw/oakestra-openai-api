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

Settings has three tabs, each with its own draft and **Save changes**: Access, Limits and Scheduler.

### Scheduler

Pick the strategy that serves `auto`. Each strategy is sent only its own config when you save:
none for `least-inflight`, and a custom strategy keeps the config it had when it stays selected.

Selecting `semantic` shows its config as a form:

- **Classifier**: the decision model that works out topic, difficulty and priority (any model that
  serves Decisions, or none), the default domain, the classifier timeout (50 to 1500 ms) and how
  many characters of the prompt it sees (100 to 20000).
- **Thresholds**: the minimum probability for a new chat (default 0.5), the switch probability that
  moves a running chat to another domain, difficulty or priority (default 0.8), and the number of
  requests in flight at which a deployment loses its domain preference (default 8, 0 for no limit).
- **Domains**: up to 26 names with a description each. The descriptions are the classifier's
  criteria.
- **Rules**: applied in order, earlier ones weigh more. A rule holds when all its conditions do
  (estimated tokens over a number, tools declared or not, hints, keywords) and then prefers the models
  whose labels match. Rules can be reordered, added and removed.

Below the form, a **Routing preview** shows each domain with the ready models that cover it, built
from the form as you edit it and the models and deployments as they are, and warns about
problems: a domain with no ready model, a model domain the list does not describe, an auto-eligible chat
model without Good at, a classifier that is empty, missing, not ready or not serving decisions,
and a rule whose preference matches no ready model. Nothing is saved until you press **Save
changes**. The design is in [semantic-routing.md](semantic-routing.md).

## Usage

The Usage page shows requests, tokens, error rate, time to first token and output speed for the
last 24 hours, 7 days or 30 days, per source (API keys or Playground), API key, model, node or
(admins only) user. Output speed is completion tokens over total request time, so it includes
prompt processing. Users who are not admins only see their own requests.

How requests are recorded and tokens counted is in [api.md](api.md#usage-records).
