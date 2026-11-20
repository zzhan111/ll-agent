import { build, type ScenarioOpts } from "./scenario.js";
const { opts, create, event } = JSON.parse(process.env.CHILD_ARGS!) as {
  opts: ScenarioOpts; create: boolean; event?: any;
};
const k = build(opts, create);
if (event) await k.handle(event);
else await k.run();
console.log("CHILD_FINISHED");
