// What the key dialog takes, and what is believed when a key is read back.
class KeyTest {

  private static void takes(String name, String key, boolean taken)
    throws Exception {
    String shape = (String) Shell.constant("CLAUDE_KEY");
    Check.that(name, key.matches(shape), taken);
  }

  static void run() throws Exception {
    String rest = "MadeUp_".repeat(10);
    takes("an ordinary key", "sk-ant-" + rest, true);
    takes("a key of 20 more", "sk-ant-" + "x".repeat(20), true);
    takes("a key of 250 more", "sk-ant-" + "x".repeat(250), true);
    takes("one too short", "sk-ant-" + "x".repeat(19), false);
    takes("one too long", "sk-ant-" + "x".repeat(251), false);
    // An admin key can change the owner's whole account.
    takes("an admin key", "sk-ant-admin" + rest, false);
    takes("a numbered admin key", "sk-ant-admin01-" + rest, false);
    takes("nothing", "", false);
    takes("a word", "hello", false);
    takes("another company's", "sk-" + rest, false);
    takes("a space inside", "sk-ant-" + rest + " " + rest, false);
    takes("a new line at the end", "sk-ant-" + rest + "\n", false);
    takes("something in front", "x sk-ant-" + rest, false);
  }
}
