// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// AGENT_UNIT: Lightweight pub/sub bus letting section panels ask the walkthrough shell to open and scroll to a step.

type Listener = (stepKey: string) => void;

const listeners = new Set<Listener>();

/** Registers a listener for open-step requests and returns an unsubscribe callback. */
export function subscribeOpenStep(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Asks the mounted walkthrough shell to open the step with this key and scroll it into view. */
export function requestOpenStep(stepKey: string): void {
  for (const listener of listeners) {
    listener(stepKey);
  }
}
