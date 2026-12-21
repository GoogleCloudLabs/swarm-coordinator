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

// AGENT_UNIT: Auto-discovered section panel rendering the Invariants & Gate Verdict summary strip.
import { InvariantsStrip } from '../components/InvariantsStrip';
import type { PanelMeta, ReviewPanelProps } from '../contracts/panel_contract';

export const panelMeta: PanelMeta = {
  id: 'invariants-summary',
  slot: 'section',
  order: 10,
};

export default function InvariantsSummaryPanel({ bundle, onJumpToFile }: ReviewPanelProps) {
  return <InvariantsStrip bundle={bundle} onJumpToFile={onJumpToFile} />;
}
