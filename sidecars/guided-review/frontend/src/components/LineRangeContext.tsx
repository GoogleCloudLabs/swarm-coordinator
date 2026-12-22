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
// AGENT_UNIT: Read-only preview of the file path, line range, and selected diff lines sent to Ask Agent.
import type { SelectedLine } from '../contracts/panel_contract';
import { locationLabel } from '../lib/line_selection';

export function LineRangeContext({ selection }: { selection: SelectedLine }) {
  return (
    <div className="line-range-context" data-testid="ask-agent-context">
      <span className="pill mono">{locationLabel(selection)}</span>
      {selection.text ? <pre className="line-range-snippet mono">{selection.text}</pre> : null}
    </div>
  );
}
