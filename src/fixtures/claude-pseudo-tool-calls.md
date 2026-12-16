
Bash
{"command":"cd /tmp/mentat-pr-review-HSamDU && ls -la . claude-6gqmYg; ls -d ~/example-infra* ~/*/example-infra* ~/*/*/example-infra* 2>/dev/null","description":"Look for a local copy of the repository"}



Bash
{"command":"ls -la /tmp/mentat-pr-review-HSamDU/*/ 2>/dev/null | head -50; find /tmp/mentat-pr-review-HSamDU \"$HOME\" -maxdepth 6 -name omni-vm.tf -not -path '*/node_modules/*' 2>/dev/null","description":"Find omni-vm.tf in local checkouts"}



Bash
{"command":"ls -la /tmp/mentat-pr-review-HSamDU/","description":"List review directory"}