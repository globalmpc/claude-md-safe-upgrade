# Contributing

1. **Share a run.** Run the tool on your own file and open an issue with the printed report and the number of rules under "to remove" that you disagree with. The report has no rule text. Please do not attach the store: it holds your rules.
2. **Send code.** `npm test` must pass. The tests use a stand-in for the `claude` CLI, so they need no login. Every bug fix comes with a test that fails without it.
