package demo;

import java.util.List;

public class Sample {
    private int x;

    public Sample() {
        this.x = 1;
    }

    @Override
    public String toString() {
        return "s";
    }

    public int get() {
        return x;
    }

    public int get(int d) {
        return x + d;
    }

    static class Inner {
        void run() {
        }
    }
}

interface Shape {
    double area();
}

enum Level {
    LOW, HIGH;

    int weight() {
        return 1;
    }
}
