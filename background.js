// background.js - opens the side panel and adds the right-click menu item.

const MENU_ID = "which-ai";

function setUp() {
  // Clicking the toolbar icon (or Alt+Shift+W) opens the side panel.
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
  setUp();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Which AI for this?",
      contexts: ["selection", "image"]
    });
  });
});

chrome.runtime.onStartup.addListener(setUp);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab) return;

  // Open first: Chrome only allows it while the click still counts as
  // something the person did.
  chrome.sidePanel.open({ tabId: tab.id }).catch(() =>
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {})
  );

  // Hand what was right-clicked (selected text or a picture) to the panel.
  chrome.storage.session.set({
    pick: {
      tabId: tab.id,
      pageUrl: info.pageUrl || tab.url || "",
      selection: (info.selectionText || "").slice(0, 4000),
      srcUrl: info.srcUrl || "",
      mediaType: info.mediaType || "",
      at: Date.now()
    }
  });
});

// Clicking "agent finished" brings back the window it ran in.
chrome.notifications.onClicked.addListener((id) => {
  const m = /^agent-(\d+)-/.exec(id);
  if (m) chrome.windows.update(+m[1], { focused: true }).catch(() => {});
  chrome.notifications.clear(id);
});
