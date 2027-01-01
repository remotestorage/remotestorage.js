# Handling events

In order to get informed about users connecting their storage, data
being transferred, the library going into offline mode, errors being
thrown, and other such things, you can listen to the events emitted by
the [RemoteStorage][1] instance, as well as [BaseClient][2] instances.

Simply register your event handler functions using the `.on()` method,
like so:

```js
remoteStorage.on('connected', () => {
  const userAddress = remoteStorage.remote.userAddress;
  console.debug(`${userAddress} connected their remote storage.`);
})

remoteStorage.on('network-offline', () => {
  console.debug(`We're offline now.`);
})

remoteStorage.on('network-online', () => {
  console.debug(`Hooray, we're back online.`);
})
```

Check out the [RemoteStorage API][1] reference for a complete list of events
and when they're emitted.

Also see *change events* in the [BaseClient API][2] reference, which you can
use to handle incoming data and changes from the remote storage server.

## Change events vs. sync events

remoteStorage.js has two different event systems that serve different purposes:

**`change` events** (on [BaseClient][2]) fire once per item when data is
loaded from the local cache during startup, and when a sync brings in a change
or a conflict from the remote storage. When several tabs of your app share the
local cache, a change brought in by one tab's sync fires in all of them, while a
conflict only fires in the tab that found it. These are the primary way to keep
your UI in sync with data. See [Loading data](./loading-data) for patterns on
using them.

::: warning
Your app's own writes do not fire `change` events by default, and neither do
writes made in other browser tabs. Their events have the origin `window`, which
you can turn on with the `changeEvents` option of the [RemoteStorage][1]
constructor. See [change events][3] for all origins.
:::

**`sync-done`** (on [RemoteStorage][1]) fires when a sync cycle completes,
which includes the cycles that push your app's own writes. It is a lifecycle
signal, not a data-change signal — it also fires for cycles where nothing
changed, and never while no remote storage is connected. It is useful as a
batch boundary (e.g. "reload once after a batch of incoming changes") but
should not be used as the sole indicator that data has changed, or that a
write has reached the server. It is not a strict boundary either: a `conflict`
event can arrive just after it, and its [`completed` status][4] tells you
whether any sync requests failed and will be retried.

::: tip
Use `change` events to know *what* changed. Use `sync-done` to know *when
the sync cycle finished*. See [Handling bulk incoming
changes](./loading-data#handling-bulk-incoming-changes) for a pattern that
combines both.
:::

[1]: ../api/remotestorage/classes/RemoteStorage.html
[2]: ../api/baseclient/classes/BaseClient.html
[3]: ../api/baseclient/classes/BaseClient.html#change-events
[4]: ../api/remotestorage/classes/RemoteStorage.html#sync-done
