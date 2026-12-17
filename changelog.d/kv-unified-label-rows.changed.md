- The kv-unified subtree search keeps the plans it composes as rows of
  numbers until it has pruned them, and makes objects only of the ones that
  are left. It chooses the same plans in less time. On made-up stores a plan
  that needs the search takes 2.3 s instead of 5.6 s at 200,000 messages, and
  6.7 s instead of 17.1 s at 350,000, where the highest memory of a request
  falls from 6.2 GB to 4.8 GB. Where little of the time is spent composing,
  it helps less: 2.2 s instead of 2.65 s on a store of 270,000 messages with
  merges waiting.
