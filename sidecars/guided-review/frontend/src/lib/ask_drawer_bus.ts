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

// AGENT_UNIT: Lightweight pub/sub bus handing off inline Ask Agent answers to the header slide-over drawer.
import type { SelectedLine } from '../contracts/panel_contract';
import type { QAResponse } from '../contracts/review_bundle';

export interface AskDrawerHandoff {
  question: string;
  response: QAResponse;
  selection: SelectedLine;
}

type Listener = (payload: AskDrawerHandoff) => void;

const listeners = new Set<Listener>();

/** Registers a listener for inline-to-drawer handoffs and returns an unsubscribe callback. */
export function subscribeAskDrawer(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Opens the header Ask Agent slide-over drawer populated with an inline Q&A exchange. */
export function openAskDrawerWith(payload: AskDrawerHandoff): void {
  for (const listener of listeners) {
    listener(payload);
  }
}
