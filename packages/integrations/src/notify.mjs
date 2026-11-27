/**
 * The orchestrator's notifier: a finished run's `notify` entry, posted
 * where it says, once.
 *
 * What a post may say is the workflow's `fields` (all of them when it
 * names none) narrowed to what the person ticked for that service in the
 * app. A repo's workflow file cannot send more than the person allowed.
 */
import { IntegrationError } from "./http.mjs";
import { RUN_FIELDS, defaultFields, runMessage } from "./message.mjs";

/** Which action posts to a service, and its parameters. */
const POSTS = {
  slack: (ref, text) => ({ action: "post", params: { text } }),
  github: (ref, text) => ({ action: "comment", params: { ref, body: text } }),
  linear: (ref, text) => ({ action: "comment", params: { ref, body: text } }),
  hubspot: (ref, text) => ({ action: "note", params: { ref, body: text } }),
};

const refuse = (message) => new IntegrationError(message, { permanent: true });

/**
 * @param {object} o
 * @param {import("./deliveries.mjs").Deliveries} o.deliveries
 * @param {(service: string) => object | null} o.open a connected connector, or null
 * @param {(service: string) => string[] | null} o.ticked the fields the person allows for a service
 */
export function createRunNotifier({ deliveries, open, ticked }) {
  return async function notify({ key, target, status, run }) {
    let service = target.to;
    let ref = target.issue ?? null;
    if (service === "source") {
      if (!run.source) throw refuse("this run did not start from an issue, so there is nothing to answer");
      service = run.source.service;
      ref = run.source.ref;
    }
    if (!POSTS[service]) throw refuse(`${service} takes no posts; notify slack instead`);
    const connector = open(service);
    if (!connector) throw refuse(`${service} is not connected; connect it in Integrations`);
    const mine = ticked(service) ?? defaultFields(RUN_FIELDS);
    const fields = (target.fields ?? mine).filter((f) => mine.includes(f));
    const text = runMessage(run, { status, fields, note: target.note ?? null });
    const { action, params } = POSTS[service](ref, text);
    const act = connector.actions[action];
    const result = await deliveries.deliver({ key, dedupe: act.dedupe, send: (o) => act.run(params, { key, ...o }) });
    if (target.state && service === "linear") {
      const moved = await deliveries.deliver({ key: `${key}/state`, dedupe: "natural", send: () => connector.actions.setState.run({ ref, state: target.state }) });
      return { ...result, state: moved.state ?? null };
    }
    return result;
  };
}
