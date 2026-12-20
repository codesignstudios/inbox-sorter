messenger.action.onClicked.addListener(async () => {
  const url = messenger.runtime.getURL("review.html");
  const tabs = await messenger.tabs.query({});
  const previous = tabs.find(tab => tab.url === url);
  if (previous) {
    await messenger.tabs.update(previous.id, {active: true});
  } else {
    await messenger.tabs.create({url});
  }
});
