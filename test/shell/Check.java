import java.util.Objects;

// Counts what was checked and reports it by group. A failed check does not
// stop the others, so one run shows everything that is wrong.
class Check {

  interface Group {
    void run() throws Exception;
  }

  private static int passed;
  private static int failed;

  static void that(String name, Object got, Object wanted) {
    if (Objects.equals(got, wanted)) {
      passed++;
      return;
    }
    failed++;
    System.out.println(
      "  FAILED " + name + "\n    got    " + got + "\n    wanted " + wanted
    );
  }

  // A group that throws, or that checks nothing, has failed.
  static void group(String name, Group group) {
    int before = passed + failed;
    try {
      group.run();
    } catch (Throwable e) {
      failed++;
      System.out.println("  FAILED " + name + " stopped early");
      e.printStackTrace(System.out);
    }
    int checks = passed + failed - before;
    if (checks == 0) that(name + " checks something", false, true);
    System.out.println(name + ": " + checks + " checks");
  }

  static void finish() {
    if (failed > 0) {
      System.out.println(
        "shell tests FAILED: " + failed + ", passed: " + passed
      );
      System.exit(1);
    }
    System.out.println("shell tests passed: " + passed);
  }
}
