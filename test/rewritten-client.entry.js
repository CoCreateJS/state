import State, { setState } from "../src/client.js";
import { actions } from "@cocreate/elements";

window.__stateSet = setState;
window.__stateDefault = State;
window.__stateActions = actions;
