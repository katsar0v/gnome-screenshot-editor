// SPDX-License-Identifier: GPL-2.0-or-later
import {CaptureRequests} from '../../extension/captureRequests.js';

function check(name, condition) {
    if (!condition)
        throw new Error(name);
    console.log(`PASS  ${name}`);
}

const requests = new CaptureRequests();
const owner = {};
check('untracked signal ignored', !requests.shouldOpen(owner));

let request = requests.begin(owner, true);
check('enabled choice opens editor', requests.shouldOpen(owner));
check('same request cannot open twice', !requests.shouldOpen(owner));
requests.end(request);

request = requests.begin(owner, false);
check('disabled choice (including non-screenshot modes) ignored', !requests.shouldOpen(owner));
requests.end(request);

request = requests.begin(owner, true);
const overlap = requests.begin(owner, true);
check('overlap ignored', !requests.shouldOpen(owner));
requests.end(overlap);
check('remaining ambiguous save ignored', !requests.shouldOpen(owner));
requests.end(request);

const old = requests.begin(owner, true);
const newOwner = {};
check('old save cannot open under new owner', !requests.shouldOpen(newOwner));
request = requests.begin(newOwner, true);
requests.end(old);
check('overlap across enable cycles ignored', !requests.shouldOpen(newOwner));
requests.end(request);

request = requests.begin(newOwner, true);
requests.end(request);
check('failed or cancelled save leaves no pending request', !requests.shouldOpen(newOwner));
request = requests.begin(newOwner, true);
check('fresh save works afterwards', requests.shouldOpen(newOwner));
requests.end(request);
