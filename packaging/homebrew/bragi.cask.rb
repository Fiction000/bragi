cask "bragi" do
  version "0.1.0"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"

  url "https://github.com/Fiction000/bragi/releases/download/v#{version}/Bragi-#{version}-arm64.dmg",
      verified: "github.com/Fiction000/bragi/"
  name "Bragi"
  desc "Local-first editorial CMS and decision ledger for human-agent co-writing"
  homepage "https://github.com/Fiction000/bragi"

  depends_on arch: :arm64
  depends_on macos: ">= :sonoma"

  app "Bragi.app"

  zap trash: [
    "~/Library/Application Support/Bragi",
    "~/Library/Preferences/dev.bragi.desktop.plist",
    "~/Library/Saved Application State/dev.bragi.desktop.savedState",
  ]
end
